import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import {
  HostClient,
  createBrowserDemoTransport,
  HOST_IPC_COMMANDS,
  type HostTransport,
} from '../src/services/hostClient.ts'
import { useRequestsStore } from '../src/stores/requests.ts'
import { useWorkspaceStore } from '../src/stores/workspace.ts'
import { isSecretLeakError } from '../src/utils/hostError.ts'

function setupStores() {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()
  let remoteNameOverride: string | null = null

  const transport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      const res = await demoTransport.invoke<T>(cmd, args)
      if (cmd === HOST_IPC_COMMANDS.workspaceGetSnapshot && remoteNameOverride) {
        const snap = res as { project: { project: { name: string } }; record: { name: string } }
        snap.project.project.name = remoteNameOverride
        snap.record.name = remoteNameOverride
      }
      return res
    },
    createChannel: demoTransport.createChannel,
    listen: demoTransport.listen,
  }

  const client = new HostClient(transport)
  const workspace = useWorkspaceStore()
  const requests = useRequestsStore()
  workspace.setClient(client)
  requests.setClient(client)

  return {
    workspace,
    requests,
    client,
    setRemoteNameOverride(name: string | null) {
      remoteNameOverride = name
    },
  }
}

test('requests store CRUD, directory rename/delete, copyFromMockApis, and persistence round-trip', async () => {
  const { workspace, requests } = setupStores()

  const list = await workspace.refreshWorkspaces()
  assert.ok(list.length >= 1)
  const demoId = list[0].record.id
  await workspace.selectWorkspace(demoId)

  assert.equal(requests.activeRequests.length, 0)
  assert.equal(requests.isDirty, false)
  assert.equal(workspace.requestsDirty, false)

  // Create, upsert, duplicate, and directory operations
  assert.equal(requests.addDirectory('billing/v1'), true)
  assert.equal(requests.addDirectory('billing/v1'), false)

  const req = requests.createDefaultSavedRequest('http', 'billing/v1')
  req.name = 'Fetch Invoices'
  req.url = 'https://api.example.com/v1/invoices'
  assert.ok(requests.upsertRequest(req))
  assert.equal(requests.isDirty, true)
  assert.equal(workspace.requestsDirty, true)
  assert.equal(workspace.apisDirty, false)
  assert.equal(workspace.hasUnsavedChanges, true)

  const copy = requests.duplicateRequest(req.id)
  assert.ok(copy)
  assert.notEqual(copy.id, req.id)
  assert.equal(copy.name, 'Fetch Invoices (Copy)')
  assert.equal(requests.activeRequests.length, 2)

  assert.equal(requests.renameDirectory('billing/v1', 'finance/v2'), true)
  assert.ok(requests.activeDirectories.includes('finance/v2'))
  assert.ok(requests.activeRequests.every((item) => item.directory_path === 'finance/v2'))

  // Save requests via workspace_save_requests
  const savedSnap = await requests.saveRequests()
  assert.ok(savedSnap)
  assert.equal(savedSnap.requests.length, 2)
  assert.equal(requests.isDirty, false)
  assert.equal(workspace.requestsDirty, false)

  // Delete directory moves requests back to root without deleting them
  assert.equal(requests.deleteDirectory('finance/v2'), true)
  assert.equal(requests.activeDirectories.length, 0)
  assert.ok(requests.activeRequests.every((item) => item.directory_path === ''))

  // Copy from existing Mock APIs without duplicating matching protocol+method+url
  const copied = requests.copyFromMockApis(workspace.activeApis, workspace.activeBaseUrl)
  assert.ok(copied.length > 0)
  const copiedAgain = requests.copyFromMockApis(workspace.activeApis, workspace.activeBaseUrl)
  assert.equal(copiedAgain.length, 0)

  assert.equal(requests.deleteRequest(copy.id), true)
})

test('requests store moveRequest, moveDirectory, custom order round-trip, and rename collision guard', async () => {
  const { workspace, requests } = setupStores()
  const list = await workspace.refreshWorkspaces()
  await workspace.selectWorkspace(list[0].record.id)

  assert.equal(requests.addDirectory('zeta'), true)
  assert.equal(requests.addDirectory('alpha'), true)
  assert.equal(requests.addDirectory('alpha/sub'), true)
  assert.deepEqual(requests.activeDirectories, ['zeta', 'alpha', 'alpha/sub'])

  const r1 = requests.createDefaultSavedRequest('http', 'alpha')
  r1.name = 'Alpha One'
  const r2 = requests.createDefaultSavedRequest('http', 'alpha')
  r2.name = 'Alpha Two'
  requests.upsertRequest(r1)
  requests.upsertRequest(r2)

  // Move request across folders
  assert.equal(requests.moveRequest(r1.id, 'zeta'), true)
  assert.equal(requests.activeRequests.find((r) => r.id === r1.id)?.directory_path, 'zeta')

  // Rename collision guard refuses colliding target path
  assert.equal(requests.renameDirectory('zeta', 'alpha'), false)
  assert.deepEqual(requests.activeDirectories, ['zeta', 'alpha', 'alpha/sub'])

  // Move directory 'alpha' (and its child 'alpha/sub') inside 'zeta'
  const moveRes = requests.moveDirectory('alpha', 'zeta')
  assert.equal(moveRes.ok, true)
  assert.equal(moveRes.newPath, 'zeta/alpha')
  assert.deepEqual(requests.activeDirectories, ['zeta', 'zeta/alpha', 'zeta/alpha/sub'])
  assert.equal(requests.activeRequests.find((r) => r.id === r2.id)?.directory_path, 'zeta/alpha')

  // Cycle rejection
  const cycleRes = requests.moveDirectory('zeta', 'zeta/alpha')
  assert.equal(cycleRes.ok, false)
  assert.equal(cycleRes.reason, 'cycle')

  // Save & verify custom non-alphabetical order round-trips
  const savedSnap = await requests.saveRequests()
  assert.ok(savedSnap)
  assert.deepEqual(savedSnap.request_directories, ['zeta', 'zeta/alpha', 'zeta/alpha/sub'])
})

test('requests store materializeRootDirectory, moveRootDirectory, deleteDirectoryWithRequests, and deleteRootRequests', async () => {
  const { workspace, requests } = setupStores()
  const list = await workspace.refreshWorkspaces()
  await workspace.selectWorkspace(list[0].record.id)

  requests.addDirectory('orders')
  const orderReq = requests.createDefaultSavedRequest('http', 'orders')
  orderReq.name = 'Order List'
  const rootReq1 = requests.createDefaultSavedRequest('http', '')
  rootReq1.name = 'Root One'
  const rootReq2 = requests.createDefaultSavedRequest('websocket', '')
  rootReq2.name = 'Root Two'
  requests.upsertRequest(orderReq)
  requests.upsertRequest(rootReq1)
  requests.upsertRequest(rootReq2)

  // Materialize collision without autoDeduplicate fails atomically
  const conflictMat = requests.materializeRootDirectory('orders')
  assert.equal(conflictMat.ok, false)
  assert.equal(conflictMat.reason, 'conflict')
  assert.equal(requests.activeRequests.find((r) => r.id === rootReq1.id)?.directory_path, '')

  // Materialize with autoDeduplicate picks unique name and migrates root requests
  const dedupMat = requests.materializeRootDirectory('orders', { autoDeduplicate: true })
  assert.equal(dedupMat.ok, true)
  assert.equal(dedupMat.dirPath, 'orders 2')
  assert.ok(requests.activeDirectories.includes('orders 2'))
  assert.equal(requests.activeRequests.find((r) => r.id === rootReq1.id)?.directory_path, 'orders 2')
  assert.equal(requests.activeRequests.find((r) => r.id === rootReq2.id)?.directory_path, 'orders 2')

  // Create fresh root requests to test moveRootDirectory
  const rootReq3 = requests.createDefaultSavedRequest('http', '')
  rootReq3.name = 'Root Three'
  requests.upsertRequest(rootReq3)

  // Atomic conflict check when moving virtual root inside orders where child collides
  requests.addDirectory('orders/RootGroup')
  const conflictMove = requests.moveRootDirectory('RootGroup', 'orders')
  assert.equal(conflictMove.ok, false)
  assert.equal(conflictMove.reason, 'conflict')
  assert.equal(requests.activeRequests.find((r) => r.id === rootReq3.id)?.directory_path, '')

  // Move virtual root inside orders cleanly
  const okMove = requests.moveRootDirectory('General', 'orders')
  assert.equal(okMove.ok, true)
  assert.equal(okMove.newPath, 'orders/General')
  assert.ok(requests.activeDirectories.includes('orders/General'))
  assert.equal(requests.activeRequests.find((r) => r.id === rootReq3.id)?.directory_path, 'orders/General')

  // deleteDirectoryWithRequests removes folder, nested folders, and their requests
  const removedIds = requests.deleteDirectoryWithRequests('orders')
  assert.deepEqual(removedIds.sort(), [orderReq.id, rootReq3.id].sort())
  assert.equal(requests.activeDirectories.includes('orders'), false)
  assert.equal(requests.activeDirectories.includes('orders/General'), false)
  assert.equal(requests.activeDirectories.includes('orders/RootGroup'), false)

  // deleteRootRequests removes only virtual root requests
  const rootReq4 = requests.createDefaultSavedRequest('http', '')
  requests.upsertRequest(rootReq4)
  const deletedRootIds = requests.deleteRootRequests()
  assert.deepEqual(deletedRootIds, [rootReq4.id])
  assert.equal(requests.activeRequests.some((r) => r.id === rootReq4.id), false)
  assert.equal(requests.activeRequests.some((r) => r.id === rootReq1.id), true)
})

test('requests store persistTreeStructure decouples tree auto-save from unsaved API drafts, plus renameRequest and duplicateDirectory', async () => {
  const { workspace, requests } = setupStores()
  const list = await workspace.refreshWorkspaces()
  await workspace.selectWorkspace(list[0].record.id)

  // Save initial baseline: orders/r1 and billing
  requests.addDirectory('orders')
  requests.addDirectory('billing')
  const baseReq = requests.createDefaultSavedRequest('http', 'orders')
  baseReq.name = 'Get Orders'
  baseReq.url = 'https://api.example.com/orders'
  requests.upsertRequest(baseReq)
  const savedBase = await requests.saveRequests()
  assert.ok(savedBase)
  assert.equal(requests.isDirty, false)

  // Tree-only renameRequest + persistTreeStructure clears isDirty immediately
  const renamed = requests.renameRequest(baseReq.id, 'List Orders')
  assert.ok(renamed)
  assert.equal(await requests.persistTreeStructure(), true)
  assert.equal(requests.isDirty, false)
  assert.equal(
    workspace.snapshot?.requests.find((r) => r.id === baseReq.id)?.name,
    'List Orders',
  )

  // Now dirty baseReq's content with an unsaved URL and plaintext secret header
  const edited = requests.createDefaultSavedRequest('http', 'orders')
  edited.id = baseReq.id
  edited.name = 'List Orders'
  edited.url = 'https://unsaved.example.com/draft'
  edited.headers = [
    { key: 'X-Api-Key', value: 'sk-plaintext-temp', enabled: true, description: '' },
  ]
  requests.upsertRequest(edited) // markContentDirty defaults to true
  assert.equal(requests.isDirty, true)

  // Also add an unsaved brand-new content draft request
  const unsavedNew = requests.createDefaultSavedRequest('http', 'orders')
  unsavedNew.name = 'Unsaved Brand New'
  unsavedNew.headers = [
    { key: 'Authorization', value: 'Bearer sk-temp-secret', enabled: true, description: '' },
  ]
  requests.upsertRequest(unsavedNew)

  // Perform tree structure move: move baseReq to billing & persistTreeStructure
  assert.equal(requests.moveRequest(baseReq.id, 'billing'), true)
  assert.equal(await requests.persistTreeStructure(), true)

  // Persisted snapshot has moved baseReq in billing with OLD url & NO secret header
  const diskBase = workspace.snapshot?.requests.find((r) => r.id === baseReq.id)
  assert.ok(diskBase)
  assert.equal(diskBase.directory_path, 'billing')
  assert.equal(diskBase.url, 'https://api.example.com/orders')
  assert.equal(diskBase.headers.length, 0)
  // Brand-new unsaved draft was NOT written to disk
  assert.equal(
    workspace.snapshot?.requests.some((r) => r.id === unsavedNew.id),
    false,
  )
  // Yet both unsaved edits remain intact in memory and isDirty stays true
  assert.equal(requests.isDirty, true)
  assert.equal(
    requests.activeRequests.find((r) => r.id === baseReq.id)?.url,
    'https://unsaved.example.com/draft',
  )
  assert.equal(
    requests.activeRequests.some((r) => r.id === unsavedNew.id),
    true,
  )

  // Duplicate directory with nested child + request
  requests.addDirectory('orders/nested')
  const nestedReq = requests.createDefaultSavedRequest('graphql', 'orders/nested')
  nestedReq.name = 'Nested GQL'
  requests.upsertRequest(nestedReq, { markContentDirty: false })
  const dupDir = requests.duplicateDirectory('orders', '副本')
  assert.equal(dupDir.ok, true)
  assert.equal(dupDir.newDirPath, 'orders 副本')
  assert.ok(requests.activeDirectories.includes('orders 副本'))
  assert.ok(requests.activeDirectories.includes('orders 副本/nested'))
  const ordersIdx = requests.activeDirectories.indexOf('orders')
  const dupIdx = requests.activeDirectories.indexOf('orders 副本')
  assert.ok(dupIdx > ordersIdx)
  assert.ok(dupDir.createdRequestIds.length >= 1)
  assert.ok(
    requests.activeRequests.some(
      (r) => r.directory_path === 'orders 副本/nested' && r.name === 'Nested GQL' && r.id !== nestedReq.id,
    ),
  )

  // Duplicate root requests into a new top-level folder
  const rootItem = requests.createDefaultSavedRequest('http', '')
  rootItem.name = 'Root Echo'
  requests.upsertRequest(rootItem, { markContentDirty: false })
  const dupRoot = requests.duplicateRootDirectory('根目录请求', '副本')
  assert.equal(dupRoot.ok, true)
  assert.equal(dupRoot.newDirPath, '根目录请求 副本')
  assert.ok(requests.activeDirectories.includes('根目录请求 副本'))
  assert.ok(
    requests.activeRequests.some(
      (r) => r.directory_path === '根目录请求 副本' && r.name === 'Root Echo' && r.id !== rootItem.id,
    ),
  )
})

test('requests store secret rejection keeps draft intact and isolates dirty state from workspace.saveWorkspace', async () => {
  const { workspace, requests } = setupStores()
  const list = await workspace.refreshWorkspaces()
  await workspace.selectWorkspace(list[0].record.id)

  // 1. Dirty both project (`apisDirty`) and requests (`requestsDirty`)
  workspace.mutateDraftProject((proj) => {
    proj.project.description = 'Unsaved mock edit'
  })
  const cleanReq = requests.createDefaultSavedRequest('http', 'orders')
  cleanReq.name = 'Clean Order Req'
  cleanReq.headers = [
    { key: 'Authorization', value: 'Bearer ${vars.ORDER_TOKEN}', enabled: true, description: '' },
  ]
  requests.upsertRequest(cleanReq)

  assert.equal(workspace.apisDirty, true)
  assert.equal(workspace.requestsDirty, true)

  // Saving requests must NOT clear workspace.apisDirty or clobber draftProject edits
  const afterReqSave = await requests.saveRequests()
  assert.ok(afterReqSave)
  assert.equal(requests.isDirty, false)
  assert.equal(workspace.requestsDirty, false)
  assert.equal(workspace.apisDirty, true)
  assert.equal(workspace.draftProject?.project.description, 'Unsaved mock edit')

  // Dirty requests again, then save workspace project: must NOT clear requests.isDirty
  const secondReq = requests.createDefaultSavedRequest('graphql', 'orders')
  secondReq.name = 'Second GQL Req'
  requests.upsertRequest(secondReq)
  assert.equal(workspace.requestsDirty, true)

  const afterProjSave = await workspace.saveWorkspace()
  assert.ok(afterProjSave)
  assert.equal(workspace.apisDirty, false)
  assert.equal(workspace.requestsDirty, true)
  assert.equal(requests.isDirty, true)
  assert.equal(requests.activeRequests.length, 2)

  // Secret rejection keeps draft & dirty state intact
  const leakyReq = requests.createDefaultSavedRequest('http')
  leakyReq.name = 'Leaky Request'
  leakyReq.headers = [
    { key: 'X-Api-Key', value: 'sk-plaintext-1234', enabled: true, description: '' },
  ]
  requests.upsertRequest(leakyReq)

  const failedSave = await requests.saveRequests()
  assert.equal(failedSave, null)
  assert.ok(requests.lastError)
  assert.equal(requests.lastError?.code, 'desktop.request_secret_plaintext_forbidden')
  assert.equal(isSecretLeakError(requests.lastError), true)
  assert.equal(requests.isDirty, true)
  assert.equal(workspace.requestsDirty, true)
  assert.ok(requests.activeRequests.some((r) => r.id === leakyReq.id))
})

test('external workspace reload protects unsaved requestsDirty edits and refreshes clean requests without clobbering apisDirty', async () => {
  const { workspace, requests, setRemoteNameOverride } = setupStores()
  const list = await workspace.refreshWorkspaces()
  const wsId = list[0].record.id
  await workspace.selectWorkspace(wsId)

  // Dirty requests only
  const draftReq = requests.createDefaultSavedRequest('http')
  draftReq.name = 'Unsaved Request'
  requests.upsertRequest(draftReq)
  assert.equal(workspace.requestsDirty, true)
  assert.equal(workspace.apisDirty, false)

  // External change inside requests/ while requestsDirty === true must trigger conflict banner
  await workspace.handleExternalWorkspaceChanged({
    workspace_id: wsId,
    root_path: '/demo/simmock-demo',
    changed_relative_paths: ['requests/collection.json'],
    parse_errors: [],
    mock_reloaded: false,
    reloaded_at_utc: new Date().toISOString(),
    reload_error: null,
  })
  assert.ok(workspace.externalChangeConflict)
  assert.equal(requests.activeRequests.length, 1)

  // Accept reload clears conflict and reloads clean state
  setRemoteNameOverride('Reloaded Workspace')
  const reloaded = await workspace.acceptExternalReload()
  assert.ok(reloaded)
  assert.equal(workspace.externalChangeConflict, null)
  assert.equal(workspace.requestsDirty, false)
  assert.equal(requests.isDirty, false)
  assert.equal(requests.activeRequests.length, 0)

  // External change inside apis/ while requestsDirty === true and apisDirty === false
  // must NOT wipe unsaved requestsDirty
  requests.upsertRequest(draftReq)
  assert.equal(requests.isDirty, true)
  await workspace.handleExternalWorkspaceChanged({
    workspace_id: wsId,
    root_path: '/demo/simmock-demo',
    changed_relative_paths: ['apis/orders.api.json'],
    parse_errors: [],
    mock_reloaded: true,
    reloaded_at_utc: new Date().toISOString(),
    reload_error: null,
  })
  assert.equal(workspace.externalChangeConflict, null)
  assert.equal(workspace.requestsDirty, true)
  assert.equal(requests.isDirty, true)
  assert.equal(requests.activeRequests.length, 1)
})

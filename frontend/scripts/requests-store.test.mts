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

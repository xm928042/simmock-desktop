import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import { useEditorDraftStore } from '../src/stores/editorDraft.ts'
import type { ApiDefinition } from '../src/services/sidecarClient.ts'

function sampleApi(body = '{"ok": true}'): ApiDefinition {
  return {
    slug: 'get-users',
    name: 'List Users',
    method: 'GET',
    path: '/users',
    stubs: [
      {
        slug: 'default',
        name: 'Default',
        is_default: true,
        status_code: 200,
        delay_ms: 0,
        headers: { 'Content-Type': 'application/json' },
        response_format: 'json',
        response_body: body,
      },
    ],
  }
}

test('editorDraft tracks dirty state and preserves unsaved edits across external workspace reloads', () => {
  setActivePinia(createPinia())
  const store = useEditorDraftStore()
  store.loadFromApi(sampleApi('{"v": 1}'))
  assert.equal(store.isDirty, false)
  assert.equal(store.draft?.responseBody, '{"v": 1}')

  store.updateBody('{"v": "local-unsaved"}')
  assert.equal(store.isDirty, true)

  // External reload arrives while dirty -> must NOT overwrite local edits
  store.onWorkspaceReloaded(sampleApi('{"v": "disk-v2"}'))
  assert.equal(store.draft?.responseBody, '{"v": "local-unsaved"}')
  assert.ok(store.pendingExternalChange)

  // Rapid second external reload updates pending snapshot while still preserving local edits
  store.onWorkspaceReloaded(sampleApi('{"v": "disk-v3"}'))
  assert.equal(store.draft?.responseBody, '{"v": "local-unsaved"}')

  store.keepLocal()
  assert.equal(store.pendingExternalChange, null)
  assert.equal(store.draft?.responseBody, '{"v": "local-unsaved"}')
  assert.equal(store.isDirty, true)

  // Now simulate external conflict again and accept external
  store.onWorkspaceReloaded(sampleApi('{"v": "disk-v4"}'))
  store.acceptExternal()
  assert.equal(store.pendingExternalChange, null)
  assert.equal(store.draft?.responseBody, '{"v": "disk-v4"}')
  assert.equal(store.isDirty, false)
})

test('editorDraft refreshes silently when clean and clears dirty after save', () => {
  setActivePinia(createPinia())
  const store = useEditorDraftStore()
  store.loadFromApi(sampleApi('{"clean": 1}'))
  assert.equal(store.isDirty, false)

  store.onWorkspaceReloaded(sampleApi('{"clean": 2}'))
  assert.equal(store.pendingExternalChange, null)
  assert.equal(store.draft?.responseBody, '{"clean": 2}')

  store.updateBody('{"saved": 3}')
  assert.equal(store.isDirty, true)
  store.markSaved(sampleApi('{"saved": 3}'))
  assert.equal(store.isDirty, false)
})

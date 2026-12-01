import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { sidecarClient, type ApiDefinition, type StubMeta } from '../services/sidecarClient.ts'

export interface EditableApiDraft {
  slug: string
  name: string
  method: string
  path: string
  stubSlug: string
  stubName: string
  statusCode: number
  delayMs: number
  responseFormat: 'json' | 'text' | 'xml' | 'html'
  headersText: string
  responseBody: string
}

function buildDraftFromApi(api: ApiDefinition, preferredStubSlug?: string | null): EditableApiDraft {
  const stubs = api.stubs ?? []
  const picked: StubMeta =
    (preferredStubSlug ? stubs.find((s) => s.slug === preferredStubSlug) : undefined) ??
    stubs.find((s) => s.is_default) ??
    stubs[0] ?? {
      slug: 'default',
      name: 'Default',
      is_default: true,
      status_code: 200,
      delay_ms: 0,
      response_format: 'json',
      headers: { 'Content-Type': 'application/json' },
      response_body: '',
    }

  const headersObj = picked.headers ?? { 'Content-Type': 'application/json' }
  const fmtRaw = picked.response_format || 'json'
  const responseFormat: EditableApiDraft['responseFormat'] =
    fmtRaw === 'xml' || fmtRaw === 'html' || fmtRaw === 'text' ? fmtRaw : 'json'

  return {
    slug: api.slug,
    name: api.name || api.path,
    method: (api.method || 'GET').toUpperCase(),
    path: api.path || '/',
    stubSlug: picked.slug || 'default',
    stubName: picked.name || 'Default',
    statusCode: typeof picked.status_code === 'number' ? picked.status_code : 200,
    delayMs: typeof picked.delay_ms === 'number' ? picked.delay_ms : 0,
    responseFormat,
    headersText: JSON.stringify(headersObj, null, 2),
    responseBody: picked.response_body ?? '',
  }
}

export const useEditorDraftStore = defineStore('editorDraft', () => {
  const baselineJson = ref<string>('')
  const draft = ref<EditableApiDraft | null>(null)
  const pendingExternalChange = ref<ApiDefinition | null>(null)
  const saving = ref<boolean>(false)
  const saveError = ref<string | null>(null)

  const isDirty = computed<boolean>(() => {
    if (!draft.value) return false
    return JSON.stringify(draft.value) !== baselineJson.value
  })

  function loadFromApi(api: ApiDefinition | null, preferredStubSlug?: string | null): void {
    pendingExternalChange.value = null
    saveError.value = null
    if (!api) {
      draft.value = null
      baselineJson.value = ''
      return
    }
    const next = buildDraftFromApi(api, preferredStubSlug)
    draft.value = next
    baselineJson.value = JSON.stringify(next)
  }

  function updateBody(nextBody: string): void {
    if (!draft.value) return
    draft.value.responseBody = nextBody
  }

  function updateField<K extends keyof EditableApiDraft>(key: K, value: EditableApiDraft[K]): void {
    if (!draft.value) return
    draft.value[key] = value
  }

  function markSaved(api?: ApiDefinition): void {
    if (!draft.value) return
    if (api) {
      loadFromApi(api, draft.value.stubSlug)
      return
    }
    baselineJson.value = JSON.stringify(draft.value)
  }

  async function saveDraft(workspaceId: number, currentApi: ApiDefinition): Promise<ApiDefinition> {
    if (!draft.value) throw new Error('No active draft')
    saving.value = true
    saveError.value = null
    try {
      let parsedHeaders: Record<string, string> = {}
      if (draft.value.headersText.trim()) {
        const raw = JSON.parse(draft.value.headersText)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('Headers must be a JSON object')
        }
        parsedHeaders = Object.fromEntries(
          Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
        )
      }

      if (
        draft.value.name !== currentApi.name ||
        draft.value.method !== currentApi.method.toUpperCase() ||
        draft.value.path !== currentApi.path
      ) {
        await sidecarClient.updateApi(workspaceId, currentApi.slug, {
          name: draft.value.name,
          method: draft.value.method,
          path: draft.value.path,
        })
      }

      await sidecarClient.updateStub(workspaceId, currentApi.slug, draft.value.stubSlug, {
        name: draft.value.stubName,
        status_code: Number(draft.value.statusCode) || 200,
        delay_ms: Math.max(0, Number(draft.value.delayMs) || 0),
        response_format: draft.value.responseFormat,
        headers: parsedHeaders,
        response_body: draft.value.responseBody,
      })

      const tree = await sidecarClient.getWorkspaceTree(workspaceId)
      const latest = tree.apis.find((a) => a.slug === currentApi.slug) ?? currentApi
      markSaved(latest)
      return latest
    } catch (e: unknown) {
      saveError.value = e instanceof Error ? e.message : String(e)
      throw e
    } finally {
      saving.value = false
    }
  }

  function onWorkspaceReloaded(latestApi: ApiDefinition | null): void {
    if (!latestApi) return
    if (draft.value && draft.value.slug !== latestApi.slug) return
    if (isDirty.value) {
      pendingExternalChange.value = latestApi
      return
    }
    loadFromApi(latestApi, draft.value?.stubSlug)
  }

  function keepLocal(): void {
    pendingExternalChange.value = null
  }

  function acceptExternal(): void {
    if (!pendingExternalChange.value) return
    const next = pendingExternalChange.value
    pendingExternalChange.value = null
    loadFromApi(next, draft.value?.stubSlug)
  }

  return {
    draft,
    isDirty,
    pendingExternalChange,
    saving,
    saveError,
    loadFromApi,
    updateBody,
    updateField,
    markSaved,
    saveDraft,
    onWorkspaceReloaded,
    keepLocal,
    acceptExternal,
  }
})

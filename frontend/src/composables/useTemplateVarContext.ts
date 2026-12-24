import { computed, onMounted, ref } from 'vue'
import { useWorkbenchStore } from '../stores/workbench.ts'
import { useWorkspaceStore } from '../stores/workspace.ts'
import type { FunctionMeta } from '../utils/fnText.ts'
import { getCachedTemplateFunctions, loadTemplateFunctionCatalog } from '../utils/templateCatalog.ts'
import { collectWorkspaceVarCatalog } from '../utils/varContext.ts'
import type { VarSuggestContext, VarSuggestMode, VarSuggestScene } from '../utils/varSuggest.ts'

export interface UseTemplateVarContextOptions {
  mode?: () => VarSuggestMode
  scene?: () => VarSuggestScene | undefined
  interfaceVars?: () => string[]
  apiKey?: () => string | null
}

const sharedFunctions = ref<FunctionMeta[]>(getCachedTemplateFunctions())
const sharedLoaded = ref(sharedFunctions.value.length > 0)

export async function ensureTemplateFunctionsLoaded(): Promise<FunctionMeta[]> {
  if (sharedFunctions.value.length > 0) {
    sharedLoaded.value = true
    return sharedFunctions.value
  }
  const items = await loadTemplateFunctionCatalog()
  if (items.length > 0) {
    sharedFunctions.value = items
    sharedLoaded.value = true
  }
  return items
}

export function useTemplateVarContext(options: UseTemplateVarContextOptions = {}) {
  const workspace = useWorkspaceStore()
  const workbench = useWorkbenchStore()

  onMounted(() => {
    void ensureTemplateFunctionsLoaded()
  })

  const varCatalog = computed(() =>
    collectWorkspaceVarCatalog(
      workspace.draftProject,
      workspace.activeEnvSlug,
      workspace.secretKeyCache,
      options.interfaceVars?.() ?? [],
      options.apiKey?.() ?? workbench.selectedMockApiKey,
    ),
  )

  const suggestContext = computed<VarSuggestContext>(() => ({
    mode: options.mode?.() ?? 'request',
    scene: options.scene?.(),
    envVars: varCatalog.value.envVars,
    globalVars: varCatalog.value.globalVars,
    interfaceVars: varCatalog.value.interfaceVars,
    functions: sharedFunctions.value,
    locale: workbench.locale,
  }))

  return {
    varCatalog,
    suggestContext,
    functionsLoaded: sharedLoaded,
    ensureLoaded: ensureTemplateFunctionsLoaded,
  }
}

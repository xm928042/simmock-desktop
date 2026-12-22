<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type * as MonacoType from 'monaco-editor'
import { useWorkbenchStore } from '../stores/workbench.ts'
import { LANG_ID, registerTplCompletion } from '../utils/tplCompletionProvider.ts'
import { loadTemplateFunctionCatalog } from '../utils/templateCatalog.ts'

const props = withDefaults(
  defineProps<{
    modelValue: string
    language?: string
    readonly?: boolean
    readOnly?: boolean
    theme?: 'dark' | 'light'
    minHeight?: number
    wordWrap?: 'on' | 'off'
  }>(),
  {
    language: 'json',
    readonly: false,
    readOnly: false,
    theme: undefined,
    minHeight: 240,
    wordWrap: 'on',
  },
)

const emit = defineEmits<{
  (e: 'update:modelValue', val: string): void
}>()

const workbench = useWorkbenchStore()
const hostRef = ref<HTMLElement | null>(null)
const monacoFailed = ref(false)

let editor: MonacoType.editor.IStandaloneCodeEditor | null = null
let monacoMod: typeof MonacoType | null = null
let suppressingChange = false

function defineThemes(m: typeof MonacoType): void {
  m.editor.defineTheme('simmock-light', {
    base: 'vs',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#fafbfc',
      'editor.foreground': '#24292f',
      'editorLineNumber.foreground': '#64748b',
      'editor.lineHighlightBackground': '#f1f5f9',
    },
  })
  m.editor.defineTheme('simmock-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#16181d',
      'editor.foreground': '#d4d4d4',
      'editorLineNumber.foreground': '#8b949e',
      'editor.lineHighlightBackground': '#1d1e22',
    },
  })
}

function activeThemeName(): string {
  const resolved = props.theme ?? workbench.theme
  return resolved === 'dark' ? 'simmock-dark' : 'simmock-light'
}

function isEditorReadOnly(): boolean {
  return Boolean(props.readonly || props.readOnly)
}

function effectiveLanguage(): string {
  if (isEditorReadOnly() && props.language === 'json') {
    return 'json'
  }
  return props.language === 'json' ? LANG_ID : props.language
}

onMounted(async () => {
  if (!hostRef.value) return
  try {
    const m = await import('monaco-editor')
    monacoMod = m
    if (!m.languages.getLanguages().some((l) => l.id === LANG_ID)) {
      m.languages.register({ id: LANG_ID })
      m.languages.setLanguageConfiguration(LANG_ID, {
        brackets: [
          ['{', '}'],
          ['[', ']'],
        ],
        autoClosingPairs: [
          { open: '{', close: '}' },
          { open: '[', close: ']' },
          { open: '"', close: '"' },
        ],
      })
    }
    defineThemes(m)
    registerTplCompletion(m, {
      loadFunctions: () => loadTemplateFunctionCatalog(),
    })

    editor = m.editor.create(hostRef.value, {
      value: props.modelValue,
      language: effectiveLanguage(),
      theme: activeThemeName(),
      readOnly: isEditorReadOnly(),
      automaticLayout: true,
      fixedOverflowWidgets: true,
      minimap: { enabled: false },
      contextmenu: false,
      fontFamily: "JetBrains Mono, ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace",
      fontSize: 12.5,
      lineHeight: 20,
      tabSize: 2,
      scrollBeyondLastLine: false,
      folding: true,
      renderLineHighlight: isEditorReadOnly() ? 'none' : 'line',
      wordWrap: props.wordWrap,
      quickSuggestions: { other: true, comments: false, strings: true },
      suggestOnTriggerCharacters: true,
      acceptSuggestionOnEnter: 'on',
      wordBasedSuggestions: 'off',
    })

    editor.onDidChangeModelContent(() => {
      if (suppressingChange || !editor) return
      emit('update:modelValue', editor.getValue())
    })
  } catch {
    monacoFailed.value = true
  }
})

watch(
  () => props.modelValue,
  (val) => {
    if (!editor) return
    if (editor.getValue() === val) return
    suppressingChange = true
    try {
      editor.setValue(val)
    } finally {
      suppressingChange = false
    }
  },
)

watch(
  () => [props.theme, workbench.theme],
  () => {
    if (monacoMod) {
      monacoMod.editor.setTheme(activeThemeName())
    }
  },
)

watch(
  () => isEditorReadOnly(),
  (ro) => {
    editor?.updateOptions({ readOnly: ro })
  },
)

watch(
  () => props.wordWrap,
  (wrap) => {
    editor?.updateOptions({ wordWrap: wrap })
  },
)

watch(
  () => props.language,
  () => {
    const model = editor?.getModel()
    if (monacoMod && model) {
      monacoMod.editor.setModelLanguage(model, effectiveLanguage())
    }
  },
)

onBeforeUnmount(() => {
  editor?.dispose()
  editor = null
})
</script>

<template>
  <div class="monaco-wrapper" :style="{ minHeight: `${minHeight}px` }">
    <div v-if="!monacoFailed" ref="hostRef" class="monaco-host" />
    <textarea
      v-else
      class="monaco-fallback sm-mono-num"
      :value="modelValue"
      :readonly="isEditorReadOnly()"
      @input="emit('update:modelValue', ($event.target as HTMLTextAreaElement).value)"
    />
  </div>
</template>

<style scoped>
.monaco-wrapper {
  flex: 1;
  min-width: 0;
  min-height: 0;
  position: relative;
  border: 1px solid var(--sm-code-border);
  border-radius: var(--sm-radius-md);
  background-color: var(--sm-code-bg);
  overflow: hidden;
}

.monaco-host {
  width: 100%;
  height: 100%;
  min-height: inherit;
}

.monaco-fallback {
  width: 100%;
  height: 100%;
  min-height: inherit;
  border: none;
  padding: var(--sm-space-3);
  background-color: var(--sm-code-bg);
  color: var(--sm-code-text);
  font-size: 12.5px;
  resize: none;
  outline: none;
}
</style>

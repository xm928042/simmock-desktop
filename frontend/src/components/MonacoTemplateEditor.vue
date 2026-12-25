<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type * as MonacoType from 'monaco-editor'
import { useWorkbenchStore } from '../stores/workbench.ts'
import { LANG_ID, registerTplCompletion } from '../utils/tplCompletionProvider.ts'
import { loadTemplateFunctionCatalog } from '../utils/templateCatalog.ts'
import type { VarSuggestScene } from '../utils/varSuggest.ts'
import VarTextArea from './common/VarTextArea.vue'

const props = withDefaults(
  defineProps<{
    modelValue: string
    language?: string
    readonly?: boolean
    readOnly?: boolean
    theme?: 'dark' | 'light'
    minHeight?: number
    wordWrap?: 'on' | 'off'
    folding?: boolean
    scene?: VarSuggestScene
  }>(),
  {
    language: 'json',
    readonly: false,
    readOnly: false,
    theme: undefined,
    minHeight: 240,
    wordWrap: 'on',
    folding: true,
    scene: undefined,
  },
)

function resolvedScene(): VarSuggestScene {
  if (props.scene) return props.scene
  return props.language === 'json' ? 'mock_body' : 'mock_text'
}

function applySceneToModel(model: MonacoType.editor.ITextModel | null | undefined): void {
  if (!model) return
  ;(model as unknown as Record<string, unknown>).__simmockScene = resolvedScene()
}

const emit = defineEmits<{
  (e: 'update:modelValue', val: string): void
}>()

const workbench = useWorkbenchStore()
const hostRef = ref<HTMLElement | null>(null)
const monacoFailed = ref(false)

let editor: MonacoType.editor.IStandaloneCodeEditor | null = null
let monacoMod: typeof MonacoType | null = null
let resizeObserver: ResizeObserver | null = null
let layoutRafId: number | null = null
let disposed = false
let suppressingChange = false
let varDecoIds: string[] = []
let varDecoTimer: ReturnType<typeof setTimeout> | null = null

function refreshVarDecorations(): void {
  if (isEditorReadOnly() || !editor || !monacoMod) return
  const model = editor.getModel()
  if (!model) return
  const text = model.getValue()
  const decorations: MonacoType.editor.IModelDeltaDecoration[] = []
  let i = 0
  while (i < text.length) {
    const open = text.indexOf('${', i)
    if (open < 0) break
    if (open > 0 && text[open - 1] === '$') {
      i = open + 2
      continue
    }
    let j = open + 2
    let depth = 1
    let inS = false
    let inD = false
    while (j < text.length && depth > 0) {
      const ch = text[j]
      if (inS) {
        if (ch === '\\') j += 1
        else if (ch === "'") inS = false
      } else if (inD) {
        if (ch === '\\') j += 1
        else if (ch === '"') inD = false
      } else if (ch === "'") inS = true
      else if (ch === '"') inD = true
      else if (ch === '$' && text[j + 1] === '{') {
        depth += 1
        j += 1
      } else if (ch === '}') {
        depth -= 1
      }
      j += 1
    }
    if (depth === 0) {
      decorations.push({
        range: monacoMod.Range.fromPositions(model.getPositionAt(open), model.getPositionAt(j)),
        options: { inlineClassName: 'mpt-var-pill' },
      })
      i = j
    } else {
      decorations.push({
        range: monacoMod.Range.fromPositions(
          model.getPositionAt(open),
          model.getPositionAt(text.length),
        ),
        options: { inlineClassName: 'mpt-var-pill mpt-var-unclosed' },
      })
      break
    }
  }
  varDecoIds = editor.deltaDecorations(varDecoIds, decorations)
}

function scheduleVarDecorations(): void {
  if (isEditorReadOnly()) return
  if (varDecoTimer) clearTimeout(varDecoTimer)
  varDecoTimer = setTimeout(refreshVarDecorations, 250)
}

function ensureMonacoEnvironment(): void {
  if (typeof window === 'undefined') return
  const win = window as unknown as { MonacoEnvironment?: unknown }
  if (!win.MonacoEnvironment) {
    win.MonacoEnvironment = {
      getWorker: () =>
        ({
          postMessage: () => {},
          terminate: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          onmessage: null,
          onerror: null,
        }) as unknown as Worker,
    }
  }
}

let monacoReadyPromise: Promise<typeof MonacoType> | null = null

function ensureMonacoInitialized(): Promise<typeof MonacoType> {
  if (!monacoReadyPromise) {
    ensureMonacoEnvironment()
    monacoReadyPromise = (async () => {
      const m = await import('monaco-editor')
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
      registerTemplateTokenizer(m)
      defineThemes(m)
      registerTplCompletion(m, {
        loadFunctions: () => loadTemplateFunctionCatalog(),
      })
      return m
    })().catch((err) => {
      monacoReadyPromise = null
      throw err
    })
  }
  return monacoReadyPromise
}

function defineThemes(m: typeof MonacoType): void {
  m.editor.defineTheme('simmock-light', {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'placeholder.bracket', foreground: 'D97706', fontStyle: 'bold' },
      { token: 'support.function', foreground: '7C3AED' },
      { token: 'variable', foreground: 'C2410C' },
      { token: 'type.identifier', foreground: '0369A1', fontStyle: 'bold' },
      { token: 'key', foreground: '1D4ED8' },
      { token: 'string', foreground: 'B91C1C' },
    ],
    colors: {
      'editor.background': '#fafbfc',
      'editor.foreground': '#24292f',
      'editorLineNumber.foreground': '#64748b',
      'editor.lineHighlightBackground': '#f1f5f9',
      'editorWidget.background': '#ffffff',
      'editorWidget.border': '#cbd5e1',
      'editorSuggestWidget.background': '#ffffff',
      'editorSuggestWidget.border': '#cbd5e1',
      'editorSuggestWidget.foreground': '#0f172a',
      'editorSuggestWidget.selectedBackground': '#e8eef3',
      'editorSuggestWidget.selectedForeground': '#0f172a',
      'editorSuggestWidget.selectedIconForeground': '#2f6690',
      'editorSuggestWidget.highlightForeground': '#2f6690',
      'editorSuggestWidget.focusHighlightForeground': '#1e465f',
      'editorSuggestWidgetStatus.foreground': '#5f6b7a',
    },
  })
  m.editor.defineTheme('simmock-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'placeholder.bracket', foreground: 'FBBF24', fontStyle: 'bold' },
      { token: 'support.function', foreground: 'C4B5FD' },
      { token: 'variable', foreground: 'FB923C' },
      { token: 'type.identifier', foreground: '38BDF8', fontStyle: 'bold' },
      { token: 'key', foreground: '93C5FD' },
      { token: 'string', foreground: 'FCA5A5' },
    ],
    colors: {
      'editor.background': '#16181d',
      'editor.foreground': '#d4d4d4',
      'editorLineNumber.foreground': '#8b949e',
      'editor.lineHighlightBackground': '#1d1e22',
      'editorWidget.background': '#2a2d34',
      'editorWidget.border': '#3a3d45',
      'editorSuggestWidget.background': '#2a2d34',
      'editorSuggestWidget.border': '#3a3d45',
      'editorSuggestWidget.foreground': '#e9e7e2',
      'editorSuggestWidget.selectedBackground': '#374252',
      'editorSuggestWidget.selectedForeground': '#e9e7e2',
      'editorSuggestWidget.selectedIconForeground': '#8fb3d9',
      'editorSuggestWidget.highlightForeground': '#8fb3d9',
      'editorSuggestWidget.focusHighlightForeground': '#a8c6e6',
      'editorSuggestWidgetStatus.foreground': '#a7a6a2',
    },
  })
}

function registerTemplateTokenizer(m: typeof MonacoType): void {
  m.languages.setMonarchTokensProvider(LANG_ID, {
    defaultToken: '',
    tokenPostfix: '.mpt',
    tokenizer: {
      root: [
        [/\/\/.*$/, 'comment'],
        [/<!--/, 'comment', '@xmlComment'],
        [/<\?/, { token: 'comment', next: '@xmlDecl' }],
        [/<![A-Z]+[^>]*>/, 'comment'],
        [/<!\[CDATA\[/, 'comment', '@xmlCdata'],
        [/\$\{/, { token: 'placeholder.bracket', next: '@placeholder' }],
        [/<\/?[A-Za-z_][\w\-.:]*/, 'tag'],
        [/\/?>/, 'delimiter'],
        [/[A-Za-z_][\w\-.:]*(?=\s*=)/, 'attribute.name'],
        [/=/, 'delimiter'],
        [/'([^'\\]|\\.)*'/, 'attribute.value'],
        [/-?\d+(\.\d+)?([eE][-+]?\d+)?/, 'number'],
        [/\b(true|false|null)\b/, 'keyword'],
        [/"(\$if|\$then|\$else|\$set|\$switch|\$default|\$raw)"/, 'type.identifier'],
        [/"([^"\\]|\\.)*"(?=\s*:)/, 'key'],
        [/"/, { token: 'string.quote', next: '@string' }],
        [/[{}[\],:]/, 'delimiter'],
      ],
      string: [
        [/\\./, 'string.escape'],
        [/\$\{/, { token: 'placeholder.bracket', next: '@placeholder' }],
        [/"/, { token: 'string.quote', next: '@pop' }],
        [/[^"\\$]+/, 'string'],
        [/\$/, 'string'],
      ],
      placeholder: [
        [/\}/, { token: 'placeholder.bracket', next: '@pop' }],
        [/[a-zA-Z_][a-zA-Z0-9_]*(?=\()/, 'support.function'],
        [
          /[a-zA-Z_\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff][a-zA-Z0-9_\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]*/,
          'variable',
        ],
        [/'([^'\\]|\\.)*'/, 'string'],
        [/"([^"\\]|\\.)*"/, 'string'],
        [/-?\d+(\.\d+)?/, 'number'],
        [/[+\-*/%=!<>|&?:.,()[\]]/, 'operator'],
      ],
      xmlComment: [
        [/-->/, { token: 'comment', next: '@pop' }],
        [/[^-]+/, 'comment'],
        [/./, 'comment'],
      ],
      xmlDecl: [
        [/\?>/, { token: 'comment', next: '@pop' }],
        [/[^?]+/, 'comment'],
        [/./, 'comment'],
      ],
      xmlCdata: [
        [/\]\]>/, { token: 'comment', next: '@pop' }],
        [/[^\]]+/, 'string'],
        [/./, 'string'],
      ],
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

function clearVarDecorations(): void {
  if (varDecoTimer) {
    clearTimeout(varDecoTimer)
    varDecoTimer = null
  }
  if (editor && varDecoIds.length > 0) {
    varDecoIds = editor.deltaDecorations(varDecoIds, [])
  }
}

function scheduleLayout(): void {
  if (disposed || !editor || !hostRef.value) return
  if (layoutRafId !== null) return
  layoutRafId = requestAnimationFrame(() => {
    layoutRafId = null
    if (disposed || !editor || !hostRef.value) return
    const width = hostRef.value.clientWidth
    const height = hostRef.value.clientHeight
    if (width > 0 && height > 0) {
      editor.layout({ width, height })
    }
  })
}

function buildReadOnlyOptions(
  readOnly: boolean,
  folding: boolean,
  wordWrap: 'on' | 'off' = props.wordWrap,
): MonacoType.editor.IEditorOptions {
  if (readOnly) {
    return {
      readOnly: true,
      renderLineHighlight: 'none',
      folding,
      matchBrackets: folding ? 'near' : 'never',
      stopRenderingLineAfter: wordWrap === 'on' ? -1 : 100_000,
      wrappingIndent: 'none',
      wrappingStrategy: 'simple',
      links: false,
      colorDecorators: false,
      occurrencesHighlight: 'off',
      selectionHighlight: false,
      renderValidationDecorations: 'off',
      unicodeHighlight: {
        ambiguousCharacters: false,
        invisibleCharacters: false,
        nonBasicASCII: false,
      },
      hover: { enabled: false },
      quickSuggestions: false,
      suggestOnTriggerCharacters: false,
      parameterHints: { enabled: false },
      codeLens: false,
      stickyScroll: { enabled: false },
      guides: { indentation: folding, bracketPairs: false },
      renderWhitespace: 'selection',
      renderControlCharacters: false,
    }
  }
  return {
    readOnly: false,
    renderLineHighlight: 'line',
    folding,
    matchBrackets: 'always',
    links: true,
    colorDecorators: true,
    occurrencesHighlight: 'singleFile',
    selectionHighlight: true,
    hover: { enabled: true },
    quickSuggestions: { other: true, comments: false, strings: true },
    suggestOnTriggerCharacters: true,
    parameterHints: { enabled: true },
    guides: { indentation: true, bracketPairs: false },
  }
}

onMounted(async () => {
  if (!hostRef.value) return
  try {
    const m = await ensureMonacoInitialized()
    if (disposed || !hostRef.value) return
    monacoMod = m

    const readOnly = isEditorReadOnly()
    const initialModel = m.editor.createModel(props.modelValue, effectiveLanguage())
    applySceneToModel(initialModel)

    editor = m.editor.create(hostRef.value, {
      model: initialModel,
      theme: activeThemeName(),
      automaticLayout: false,
      fixedOverflowWidgets: true,
      largeFileOptimizations: true,
      maxTokenizationLineLength: readOnly ? 4000 : 20000,
      minimap: { enabled: false },
      contextmenu: false,
      fontFamily: "JetBrains Mono, ui-monospace, 'SFMono-Regular', Menlo, Consolas, 'Noto Sans SC Variable', 'PingFang SC', 'Microsoft YaHei UI', monospace",
      fontSize: 12.5,
      lineHeight: 20,
      tabSize: 2,
      scrollBeyondLastLine: false,
      scrollbar: { alwaysConsumeMouseWheel: false },
      wordWrap: props.wordWrap,
      wordWrapOverride1: props.wordWrap,
      acceptSuggestionOnEnter: 'on',
      wordBasedSuggestions: 'off',
      suggest: { showWords: false, showStatusBar: true, showInlineDetails: true },
      ...buildReadOnlyOptions(readOnly, props.folding, props.wordWrap),
    })

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        scheduleLayout()
      })
      resizeObserver.observe(hostRef.value)
    }
    scheduleLayout()

    editor.onDidChangeModelContent(() => {
      if (isEditorReadOnly()) return
      scheduleVarDecorations()
      if (suppressingChange || !editor) return
      emit('update:modelValue', editor.getValue())
    })
    if (!readOnly) {
      refreshVarDecorations()
    }
  } catch {
    if (!disposed) {
      monacoFailed.value = true
    }
  }
})

watch(
  () => [props.modelValue, props.language, props.scene] as const,
  ([val]) => {
    if (!editor || !monacoMod) return
    const model = editor.getModel()
    if (!model) return
    const targetLang = effectiveLanguage()
    const langChanged = model.getLanguageId() !== targetLang
    const valueChanged = model.getValue() !== val

    // When switching to plaintext (raw mode), switch language FIRST so Monaco
    // never tokenizes the new raw payload with the previous HTML/JSON grammar.
    if (langChanged && targetLang === 'plaintext') {
      monacoMod.editor.setModelLanguage(model, 'plaintext')
    }

    if (valueChanged) {
      suppressingChange = true
      try {
        model.setValue(val)
      } finally {
        suppressingChange = false
      }
    }

    if (langChanged && targetLang !== 'plaintext') {
      monacoMod.editor.setModelLanguage(model, targetLang)
    }

    applySceneToModel(model)
    if (valueChanged && !isEditorReadOnly()) {
      scheduleVarDecorations()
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
    editor?.updateOptions(buildReadOnlyOptions(ro, props.folding, props.wordWrap))
    if (ro) {
      clearVarDecorations()
    } else {
      scheduleVarDecorations()
    }
  },
)

watch(
  () => props.wordWrap,
  (wrap) => {
    if (!editor) return
    const anchorLine = editor.getVisibleRanges()[0]?.startLineNumber ?? 1
    const readOnly = isEditorReadOnly()
    editor.updateOptions({
      wordWrap: wrap,
      wordWrapOverride1: wrap,
      ...(readOnly
        ? { stopRenderingLineAfter: wrap === 'on' ? -1 : 100_000 }
        : {}),
    })
    if (wrap === 'on') {
      editor.setScrollLeft(0)
    }
    editor.setScrollTop(editor.getTopForLineNumber(anchorLine))
  },
)

watch(
  () => props.folding,
  (folding) => {
    const readOnly = isEditorReadOnly()
    editor?.updateOptions({
      folding,
      matchBrackets: readOnly ? (folding ? 'near' : 'never') : 'always',
      guides: { indentation: readOnly ? folding : true, bracketPairs: false },
    })
  },
)

defineExpose({
  getScrollTop: (): number => editor?.getScrollTop() ?? 0,
  setScrollTop: (top: number): void => {
    editor?.setScrollTop(top)
  },
  focus: (): void => {
    editor?.focus()
  },
  layout: (): void => {
    scheduleLayout()
  },
})

onBeforeUnmount(() => {
  disposed = true
  if (varDecoTimer) {
    clearTimeout(varDecoTimer)
    varDecoTimer = null
  }
  if (layoutRafId !== null) {
    cancelAnimationFrame(layoutRafId)
    layoutRafId = null
  }
  resizeObserver?.disconnect()
  resizeObserver = null
  const model = editor?.getModel() ?? null
  editor?.dispose()
  editor = null
  model?.dispose()
})
</script>

<template>
  <div class="monaco-wrapper" :style="{ minHeight: `${minHeight}px` }">
    <div v-if="!monacoFailed" ref="hostRef" class="monaco-host" />
    <VarTextArea
      v-else
      textarea-class="monaco-fallback sm-mono-num"
      :model-value="modelValue"
      :readonly="isEditorReadOnly()"
      :rows="10"
      :scene="resolvedScene()"
      @update:model-value="emit('update:modelValue', $event)"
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

/* SimMock variable pills: orange pill for closed `${...}`, dashed red for unclosed */
:deep(.mpt-var-pill) {
  background: var(--sm-code-var-pill-bg);
  border-radius: 4px;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
}

:deep(.mpt-var-unclosed) {
  background: var(--sm-code-var-unclosed-bg);
  border-bottom: 1px dashed var(--sm-code-var-unclosed-border);
}
</style>

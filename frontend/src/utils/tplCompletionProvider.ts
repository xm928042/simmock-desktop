/**
 * Module-scoped Monaco completion / hover provider registration for Desktop.
 *
 * Delegates ALL suggestion matching, prefix filtering, alias auto-correction (e.g. `faker_jp.`
 * -> `faker_ja.`), JSON directive key detection, and default-args snippets directly to the
 * single-source engine `templateSuggestEngine.ts` (synced from `simmock-core`).
 */
import type * as MonacoType from 'monaco-editor/esm/vs/editor/editor.api'
import {
  type BankVarMeta,
  type EnvVarMeta,
} from './tplCompletion.ts'
import {
  DIRECTIVE_DOCS,
  computeTemplateSuggestions,
  matchFakerNamespacePrefix,
  type UnifiedSuggestionItem,
} from './templateSuggestEngine.ts'
import { i18n } from '../i18n/index.ts'
import { fnDescriptionOf, fnNameOf, fnSignatureOf, type FunctionMeta } from './fnText.ts'
import { translateEngineDetailKey } from './varSuggest.ts'

const tr = (key: string, named?: Record<string, unknown>): string =>
  i18n.global.t(translateEngineDetailKey(key), named ?? {}) as string

export const LANG_ID = 'simmock-template'
/** All Monaco languages used by request/mock bodies where `${...}` templates may appear.
 *  Keep `LANG_ID` last so existing tests inspecting the last registered language stay compatible. */
export const TEMPLATE_COMPLETION_LANGUAGES = [
  'json',
  'plaintext',
  'xml',
  'html',
  'javascript',
  'graphql',
  LANG_ID,
] as const

let monacoRef: typeof MonacoType | null = null
let _completionRegistered = false
let _hoverRegistered = false
let _completionDisposables: MonacoType.IDisposable[] = []
let _hoverDisposables: MonacoType.IDisposable[] = []
let _deps: TplCompletionDeps | null = null

interface GlobalTplDisposables {
  completion: MonacoType.IDisposable[]
  hover: MonacoType.IDisposable[]
}
const GLOBAL_DISPOSABLES_KEY = Symbol.for('simmock.desktop.tplCompletionDisposables')
function getGlobalDisposables(): GlobalTplDisposables {
  const root = globalThis as Record<PropertyKey, unknown>
  let slot = root[GLOBAL_DISPOSABLES_KEY] as GlobalTplDisposables | undefined
  if (!slot) {
    slot = { completion: [], hover: [] }
    root[GLOBAL_DISPOSABLES_KEY] = slot
  }
  return slot
}

let _functionsCache: FunctionMeta[] | null = null
let _functionsPromise: Promise<FunctionMeta[]> | null = null

let envVars: EnvVarMeta[] = []
let workspaceVars: BankVarMeta[] = []
let interfaceCaps: string[] = []

export interface TplCompletionDeps {
  loadFunctions: () => Promise<FunctionMeta[]>
}

const DIRECTIVE_MAP = new Map(DIRECTIVE_DOCS.map((d) => [d.key, d]))
const HOVER_CTX_MAP: Record<string, string> = {
  vars: 'tplProvider.ctxVars',
  request: 'tplProvider.ctxRequest',
  path: 'tplProvider.ctxPath',
  faker: 'tplProvider.ctxFaker',
}

async function ensureFunctions(): Promise<FunctionMeta[]> {
  if (_functionsCache && _functionsCache.length > 0) return _functionsCache
  if (!_functionsPromise) {
    _functionsPromise = (_deps?.loadFunctions() ?? Promise.resolve([]))
      .then((f) => {
        if (f.length > 0) _functionsCache = f
        return f
      })
      .catch(() => [])
      .finally(() => {
        _functionsPromise = null
      })
  }
  return _functionsPromise
}

function toMonacoKind(
  kind: UnifiedSuggestionItem['monacoKind'],
): MonacoType.languages.CompletionItemKind {
  return monacoRef!.languages.CompletionItemKind[kind]
}

function formatDetail(item: UnifiedSuggestionItem): string | undefined {
  if (item.isSecret) return tr('varSuggest.secretMasked')
  if (item.kind === 'function' || item.kind === 'faker') {
    if (item.signature && item.returns) return `${item.signature} -> ${item.returns}`
    if (item.signature) return item.signature
  }
  if (item.detail && item.detail.trim()) return item.detail
  if (item.detailKey) return tr(item.detailKey)
  return undefined
}

function formatDocumentation(item: UnifiedSuggestionItem): MonacoType.IMarkdownString | undefined {
  if (item.isSecret) return undefined
  if (item.monacoKind === 'Keyword' && item.signature && item.detailKey) {
    return { value: '```\n' + item.signature + '\n```\n\n' + tr(item.detailKey) }
  }
  if (item.kind === 'function' || item.kind === 'faker') {
    const parts: string[] = []
    if (item.detail) parts.push(item.detail)
    if (item.correctedFromAlias) parts.push(`*${tr('varSuggest.aliasCorrected')}*`)
    if (item.example) parts.push(tr('tplProvider.examplePrefix') + item.example + '`')
    return parts.length ? { value: parts.join('\n\n') } : undefined
  }
  if (item.documentation) {
    const value = item.documentation.startsWith('tplCompletion.')
      ? tr(item.documentation)
      : item.documentation
    return { value }
  }
  return undefined
}

function activeLocale(): string {
  const loc = i18n.global.locale
  return typeof loc === 'string' ? loc : (loc as { value?: string })?.value ?? 'zh-CN'
}

export function setCompletionEnvVars(vars: EnvVarMeta[]): void {
  envVars = vars.slice()
}

export function setCompletionWorkspaceVars(vars: BankVarMeta[]): void {
  workspaceVars = vars.slice()
}

export function setCompletionCaptureVars(caps: string[]): void {
  interfaceCaps = caps.slice()
}

export function disposeTplCompletion(): void {
  const globalSlot = getGlobalDisposables()
  for (const d of new Set([..._completionDisposables, ...globalSlot.completion])) d.dispose()
  for (const d of new Set([..._hoverDisposables, ...globalSlot.hover])) d.dispose()
  _completionDisposables = []
  _hoverDisposables = []
  globalSlot.completion = []
  globalSlot.hover = []
  _completionRegistered = false
  _hoverRegistered = false
  _functionsCache = null
  _functionsPromise = null
  envVars = []
  workspaceVars = []
  interfaceCaps = []
}

export function registerTplCompletion(
  m: typeof MonacoType,
  deps: TplCompletionDeps,
): boolean {
  monacoRef = m
  _deps = deps
  if (_completionRegistered) return false
  _completionRegistered = true

  const globalSlot = getGlobalDisposables()
  for (const d of globalSlot.completion) d.dispose()
  globalSlot.completion = []

  const completionProvider: MonacoType.languages.CompletionItemProvider = {
    triggerCharacters: ['.', '$', '{'],
    async provideCompletionItems(model, position) {
      const line = model.getLineContent(position.lineNumber)
      const beforeCaret = line.slice(0, position.column - 1)
      const afterCaret = line.slice(position.column - 1)
      const functions = await ensureFunctions()

      const modelScene = (model as unknown as Record<string, unknown>).__simmockScene as
        | import('./templateSuggestEngine.ts').VarSuggestScene
        | undefined
      const langId = typeof model.getLanguageId === 'function' ? model.getLanguageId() : LANG_ID
      const defaultScene = langId === 'json' || langId === LANG_ID ? 'mock_body' : 'mock_text'
      const res = computeTemplateSuggestions({
        beforeCaret,
        afterCaret,
        mode: modelScene === 'mock_body' || modelScene === 'mock_text' ? 'mock' : 'request',
        scene: modelScene ?? defaultScene,
        includeFlatVars: true,
        includeEnvVars: true,
        envVars: envVars.map((v) => ({
          key: v.key,
          envName: v.envName,
          description: v.description,
          isSecret: v.isSecret,
        })),
        globalVars: workspaceVars.map((v) => ({
          name: v.name,
          description: v.description,
          source: v.source,
          isSecret: v.isSecret,
        })),
        interfaceVars: interfaceCaps.map((name) => ({ name })),
        functions,
        locale: activeLocale(),
        templateSuggest: true,
        isMonaco: true,
      })

      if (res.trigger === 'none') {
        return { suggestions: [] }
      }

      const range = new monacoRef!.Range(
        position.lineNumber,
        Math.max(1, position.column - res.replaceLen),
        position.lineNumber,
        position.column,
      )

      const suggestions: MonacoType.languages.CompletionItem[] = res.items.map((item) => {
        const out: MonacoType.languages.CompletionItem = {
          label: item.label,
          kind: toMonacoKind(item.monacoKind),
          insertText: item.monacoInsertText,
          filterText: item.filterText,
          range,
        }
        const detail = formatDetail(item)
        if (detail) out.detail = detail
        const documentation = formatDocumentation(item)
        if (documentation) out.documentation = documentation
        if (item.sortText) out.sortText = item.sortText
        if (item.monacoIsSnippet) {
          out.insertTextRules = monacoRef!.languages.CompletionItemInsertTextRule.InsertAsSnippet
        }
        if (item.retriggerSuggest) {
          out.command = { id: 'editor.action.triggerSuggest', title: 'Trigger Suggest' }
        }
        return out
      })

      return { incomplete: true, suggestions }
    },
  }

  for (const lang of TEMPLATE_COMPLETION_LANGUAGES) {
    _completionDisposables.push(m.languages.registerCompletionItemProvider(lang, completionProvider))
  }
  globalSlot.completion = [..._completionDisposables]

  if (!_hoverRegistered) {
    _hoverRegistered = true
    for (const d of globalSlot.hover) d.dispose()
    globalSlot.hover = []
    const hoverProvider: MonacoType.languages.HoverProvider = {
      async provideHover(model, position) {
        const word = model.getWordAtPosition(position)
        if (!word) return null
        const line = model.getLineContent(position.lineNumber)
        const token = word.word

        const charBefore = word.startColumn >= 2 ? line.charAt(word.startColumn - 2) : ''
        const dollarKey = charBefore === '$' ? '$' + token : null
        if (dollarKey && DIRECTIVE_MAP.has(dollarKey)) {
          const d = DIRECTIVE_MAP.get(dollarKey)!
          return {
            range: new monacoRef!.Range(
              position.lineNumber,
              word.startColumn - 1,
              position.lineNumber,
              word.endColumn,
            ),
            contents: [
              { value: tr('tplProvider.directiveHeader', { key: dollarKey }) },
              { value: '```\n' + d.signature + '\n```' },
              { value: tr(d.descriptionKey) },
            ],
          }
        }

        const prefix = line.slice(0, word.startColumn - 1)
        const lastOpen = prefix.lastIndexOf('${')
        const lastClose = prefix.lastIndexOf('}')
        if (lastOpen < 0 || lastOpen < lastClose) return null

        const functions = await ensureFunctions()
        let fn = functions.find((f) => f.name === token)
        if (!fn) {
          const fakerMatch = matchFakerNamespacePrefix(token)
          if (fakerMatch) {
            const canonical = `faker.${token.slice(fakerMatch.matchedPrefix.length)}`
            fn = functions.find((f) => f.name === canonical)
          }
        }
        if (fn) {
          return {
            contents: [
              { value: `**${fnNameOf(fn)}** — \`${fn.category}\`` },
              { value: '```\n' + fnSignatureOf(fn) + ' -> ' + fn.returns + '\n```' },
              { value: fnDescriptionOf(fn) },
              { value: tr('tplProvider.examplePrefix') + fn.example + '`' },
            ],
          }
        }

        const ctxKey = HOVER_CTX_MAP[token]
        if (ctxKey) {
          return { contents: [{ value: `**${token}** — ${tr(ctxKey)}` }] }
        }
        return null
      },
    }
    for (const lang of TEMPLATE_COMPLETION_LANGUAGES) {
      _hoverDisposables.push(m.languages.registerHoverProvider(lang, hoverProvider))
    }
    globalSlot.hover = [..._hoverDisposables]
  }

  return true
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposeTplCompletion()
  })
}

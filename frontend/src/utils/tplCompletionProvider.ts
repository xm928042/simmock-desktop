import type * as MonacoType from 'monaco-editor/esm/vs/editor/editor.api'
import {
  buildDirectGlobalVarSeeds,
  buildEnvVarSeeds,
  buildGlobalVarSeeds,
  buildInterfaceVarSeeds,
  buildRootTemplateVarSeeds,
  buildVarsNamespaceSeeds,
  matchVarsPrefix,
  memberExprAt,
  typedReplaceRange,
  type BankVarMeta,
  type EnvVarMeta,
  type SeedKind,
} from './tplCompletion.ts'
import { i18n } from '../i18n/index.ts'
import { fnDescriptionOf, fnNameOf, fnSignatureOf, type FunctionMeta } from './fnText.ts'

const tr = (key: string, named?: Record<string, unknown>): string =>
  i18n.global.t(key, named ?? {}) as string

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
const INSERTABLE = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/
const BARE_DOLLAR_RE = /(^|[^$])\$([\p{ID_Start}_][\p{ID_Continue}$.]*)?$/u

function isJsonDirectiveKeyPos(prefix: string, afterCursor: string): boolean {
  if (!/"\$[\p{ID_Start}_]*$/u.test(prefix)) return false
  return /^"\s*:/.test(afterCursor) || /^\s*(?:[{,]\s*)?"\$[\p{ID_Start}_]*$/u.test(prefix)
}

async function provideBareDollarCompletions(
  prefix: string,
  afterCursor: string,
  position: MonacoType.IPosition,
): Promise<MonacoType.languages.CompletionList> {
  const m = BARE_DOLLAR_RE.exec(prefix)
  if (!m) return { suggestions: [] }

  const bareTyped = m[2] ?? ''
  const bareRange = new monacoRef!.Range(
    position.lineNumber,
    Math.max(1, position.column - (1 + bareTyped.length)),
    position.lineNumber,
    position.column,
  )
  const suggestions: MonacoType.languages.CompletionItem[] = []

  // JSON key position (e.g. `"$": ...`) prioritizes SimMock directive keywords ($if, $set, ...)
  if (isJsonDirectiveKeyPos(prefix, afterCursor)) {
    const qLower = bareTyped.toLowerCase()
    for (const [key, doc] of Object.entries(DIRECTIVE_DOCS)) {
      if (qLower && !key.slice(1).toLowerCase().startsWith(qLower)) continue
      suggestions.push({
        label: key,
        kind: monacoRef!.languages.CompletionItemKind.Keyword,
        insertText: key,
        filterText: key,
        detail: tr(doc.descriptionKey),
        documentation: { value: '```\n' + doc.signature + '\n```\n\n' + tr(doc.descriptionKey) },
        sortText: `00_${key}`,
        range: bareRange,
      })
    }
  }

  if (bareTyped.startsWith('request.')) {
    const reqItems: MonacoType.languages.CompletionItem[] = REQUEST_PROPS.map((p) => {
      const fullExpr = `request.${p.label}`
      return {
        label: p.label,
        kind: monacoRef!.languages.CompletionItemKind.Field,
        insertText: `\${${fullExpr}}`,
        filterText: `$${fullExpr}`,
        detail: tr(p.detailKey),
        range: bareRange,
      }
    })
    return { incomplete: true, suggestions: [...suggestions, ...reqItems] }
  }

  if (bareTyped.startsWith('faker.')) {
    const functions = await ensureFunctions()
    const typedFaker = bareTyped.slice('faker.'.length).toLowerCase()
    const fakerItems: MonacoType.languages.CompletionItem[] = functions
      .filter((f) => f.name.startsWith('faker.'))
      .filter((f) => !typedFaker || f.name.slice('faker.'.length).toLowerCase().includes(typedFaker))
      .map((f) => {
        const shortName = f.name.slice('faker.'.length)
        const insertable = INSERTABLE.test(f.name)
        const hasParens = insertable && f.signature.includes('(')
        return {
          label: shortName,
          kind: monacoRef!.languages.CompletionItemKind.Function,
          insertText: hasParens
            ? `\\\${${f.name}($0)}`
            : insertable
              ? `\${${f.name}}`
              : fnNameOf(f),
          ...(hasParens
            ? { insertTextRules: monacoRef!.languages.CompletionItemInsertTextRule.InsertAsSnippet }
            : {}),
          filterText: `$${f.name}`,
          detail: `${fnSignatureOf(f)} -> ${f.returns}`,
          documentation: {
            value: fnDescriptionOf(f) + '\n\n' + tr('tplProvider.examplePrefix') + f.example + '`',
          },
          range: bareRange,
        }
      })
    return { incomplete: true, suggestions: [...suggestions, ...fakerItems] }
  }

  const varsMatch = matchVarsPrefix(bareTyped)
  if (varsMatch) {
    const envKeys = new Set(envVars.map((v) => v.key))
    const seeds =
      varsMatch.level === 'members'
        ? varsMatch.ns === 'interface'
          ? buildInterfaceVarSeeds(interfaceCaps, varsMatch.typed)
          : buildGlobalVarSeeds(workspaceVars, varsMatch.typed)
        : [
            ...buildVarsNamespaceSeeds(bareTyped),
            ...buildEnvVarSeeds(envVars, bareTyped === 'vars' ? '' : varsMatch.typed, bareTyped),
            ...buildDirectGlobalVarSeeds(
              workspaceVars,
              bareTyped === 'vars' ? '' : varsMatch.typed,
              bareTyped,
              envKeys,
            ),
          ]
    const varsItems: MonacoType.languages.CompletionItem[] = seeds.map((s) => {
      if (varsMatch.level === 'members') {
        const fullExpr = `vars.${varsMatch.ns}.${s.insertText}`
        return {
          ...s,
          kind: seedKindToMonaco(s.kind),
          insertText: `\${${fullExpr}}`,
          filterText: `$${fullExpr}`,
          range: bareRange,
        }
      }
      if (s.kind === 'Field') {
        const fullNs = `vars.${s.label}`
        return {
          ...s,
          kind: seedKindToMonaco(s.kind),
          insertText: `\\\${${fullNs}.$0}`,
          insertTextRules: monacoRef!.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          command: { id: 'editor.action.triggerSuggest', title: 'Trigger Suggest' },
          filterText: `$${fullNs}`,
          range: bareRange,
        }
      }
      const fullVar = `vars.${s.label}`
      return {
        ...s,
        kind: seedKindToMonaco(s.kind),
        insertText: `\${${fullVar}}`,
        filterText: `$${fullVar}`,
        range: bareRange,
      }
    })
    return { incomplete: true, suggestions: [...suggestions, ...varsItems] }
  }

  const rootVarItems: MonacoType.languages.CompletionItem[] = buildRootTemplateVarSeeds(
    envVars,
    workspaceVars,
    interfaceCaps,
    bareTyped,
  ).map((s) => ({
    ...s,
    kind: seedKindToMonaco(s.kind),
    insertText: `\${${s.insertText}}`,
    filterText: `$${s.insertText}`,
    range: bareRange,
  }))

  const varItems: MonacoType.languages.CompletionItem[] = CTX_VARS.map((v) =>
    v.triggerSuggest
      ? {
          label: v.label,
          kind: monacoRef!.languages.CompletionItemKind.Variable,
          insertText: `\\\${${v.insertText}$0}`,
          insertTextRules: monacoRef!.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          filterText: `$${v.insertText}`,
          detail: tr(v.detailKey),
          sortText: v.sortText,
          command: { id: 'editor.action.triggerSuggest', title: 'Trigger Suggest' },
          range: bareRange,
        }
      : {
          label: v.label,
          kind: monacoRef!.languages.CompletionItemKind.Variable,
          insertText: `\${${v.insertText}}`,
          filterText: `$${v.insertText}`,
          detail: tr(v.detailKey),
          sortText: v.sortText,
          range: bareRange,
        },
  )

  const functions = await ensureFunctions()
  const toFnItem = (f: FunctionMeta, prefixSort: string): MonacoType.languages.CompletionItem => {
    const insertable = INSERTABLE.test(f.name)
    const hasParens = insertable && f.signature.includes('(')
    const displayName = fnNameOf(f)
    return {
      label: displayName,
      kind: monacoRef!.languages.CompletionItemKind.Function,
      insertText: hasParens
        ? `\\\${${f.name}($0)}`
        : insertable
          ? `\${${f.name}}`
          : displayName,
      ...(hasParens
        ? { insertTextRules: monacoRef!.languages.CompletionItemInsertTextRule.InsertAsSnippet }
        : {}),
      filterText: `$${insertable ? f.name : displayName}`,
      detail: `${fnSignatureOf(f)} -> ${f.returns}`,
      documentation: {
        value: fnDescriptionOf(f) + '\n\n' + tr('tplProvider.examplePrefix') + f.example + '`',
      },
      sortText: `${prefixSort}_${f.name}`,
      range: bareRange,
    }
  }

  const builtinFnItems = functions
    .filter((f) => !f.name.startsWith('faker.'))
    .map((f) => toFnItem(f, '20'))
  const fakerFnItems = functions
    .filter((f) => f.name.startsWith('faker.'))
    .map((f) => toFnItem(f, '30'))

  return {
    incomplete: true,
    suggestions: [...suggestions, ...rootVarItems, ...varItems, ...builtinFnItems, ...fakerFnItems],
  }
}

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

const CTX_VARS = [
  { label: 'vars.', insertText: 'vars.', detailKey: 'tplProvider.ctxVars', triggerSuggest: true, sortText: '10_vars' },
  { label: 'request.', insertText: 'request.', detailKey: 'tplProvider.ctxRequest', triggerSuggest: true, sortText: '11_request' },
  { label: 'path', insertText: 'path', detailKey: 'tplProvider.ctxPath', triggerSuggest: false, sortText: '12_path' },
  { label: 'faker.', insertText: 'faker.', detailKey: 'tplProvider.ctxFaker', triggerSuggest: true, sortText: '13_faker' },
]

const REQUEST_PROPS = [
  { label: 'method', detailKey: 'tplProvider.propMethod' },
  { label: 'path', detailKey: 'tplProvider.propPath' },
  { label: 'headers', detailKey: 'tplProvider.propHeaders' },
  { label: 'query', detailKey: 'tplProvider.propQuery' },
  { label: 'path_params', detailKey: 'tplProvider.propPathParams' },
  { label: 'body', detailKey: 'tplProvider.propBody' },
  { label: 'raw_body', detailKey: 'tplProvider.propRawBody' },
  { label: 'form', detailKey: 'tplProvider.propForm' },
  { label: 'client_ip', detailKey: 'tplProvider.propClientIp' },
]

const DIRECTIVE_DOCS: Record<string, { signature: string; descriptionKey: string }> = {
  $if: {
    signature: '"$if": "<expr>", "$then": <node>, "$else": <node>',
    descriptionKey: 'tplProvider.directiveIf',
  },
  $then: {
    signature: '"$then": <node>',
    descriptionKey: 'tplProvider.directiveThen',
  },
  $else: {
    signature: '"$else": <node>',
    descriptionKey: 'tplProvider.directiveElse',
  },
  $set: {
    signature: '"$set": { "name": <value>, ... }',
    descriptionKey: 'tplProvider.directiveSet',
  },
  $switch: {
    signature: '"$switch": [ { "$if": "<expr>", "$then": <node> }, ..., { "$else": <node> } ]',
    descriptionKey: 'tplProvider.directiveSwitch',
  },
  $raw: {
    signature: '"$raw": <node>',
    descriptionKey: 'tplProvider.directiveRaw',
  },
}

async function ensureFunctions(): Promise<FunctionMeta[]> {
  if (_functionsCache) return _functionsCache
  if (!_functionsPromise) {
    _functionsPromise = (_deps?.loadFunctions() ?? Promise.resolve([]))
      .then((f) => {
        _functionsCache = f
        return _functionsCache
      })
      .catch(() => [])
  }
  return _functionsPromise
}

function seedKindToMonaco(kind: SeedKind): MonacoType.languages.CompletionItemKind {
  return monacoRef!.languages.CompletionItemKind[kind]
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
      const prefix = line.slice(0, position.column - 1)
      const lastOpen = prefix.lastIndexOf('${')
      const lastClose = prefix.lastIndexOf('}')
      if (lastOpen < 0 || lastOpen < lastClose) {
        return provideBareDollarCompletions(prefix, line.slice(position.column - 1), position)
      }

      const inner = prefix.slice(lastOpen + 2)
      const expr = memberExprAt(inner)
      const range = new monacoRef!.Range(
        position.lineNumber,
        Math.max(1, position.column - expr.length),
        position.lineNumber,
        position.column,
      )

      if (expr.startsWith('request.')) {
        return {
          incomplete: true,
          suggestions: REQUEST_PROPS.map((p) => ({
            label: p.label,
            kind: monacoRef!.languages.CompletionItemKind.Field,
            insertText: `request.${p.label}`,
            detail: tr(p.detailKey),
            range,
          })),
        }
      }

      if (expr.startsWith('faker.')) {
        const functions = await ensureFunctions()
        const typedFaker = expr.slice('faker.'.length).toLowerCase()
        const fakerItems = functions
          .filter((f) => f.name.startsWith('faker.'))
          .filter((f) => !typedFaker || f.name.slice('faker.'.length).toLowerCase().includes(typedFaker))
          .map((f) => {
            const shortName = f.name.slice('faker.'.length)
            return {
              label: shortName,
              kind: monacoRef!.languages.CompletionItemKind.Function,
              insertText: INSERTABLE.test(f.name)
                ? f.signature.includes('(')
                  ? `${f.name}($0)`
                  : f.name
                : fnNameOf(f),
              insertTextRules: monacoRef!.languages.CompletionItemInsertTextRule.InsertAsSnippet,
              detail: `${fnSignatureOf(f)} -> ${f.returns}`,
              documentation: {
                value: fnDescriptionOf(f) + '\n\n' + tr('tplProvider.examplePrefix') + f.example + '`',
              },
              range,
            }
          })
        return { incomplete: true, suggestions: fakerItems }
      }

      const varsMatch = matchVarsPrefix(inner)
      if (varsMatch) {
        const envKeys = new Set(envVars.map((v) => v.key))
        const seeds =
          varsMatch.level === 'members'
            ? varsMatch.ns === 'interface'
              ? buildInterfaceVarSeeds(interfaceCaps, varsMatch.typed)
              : buildGlobalVarSeeds(workspaceVars, varsMatch.typed)
            : [
                ...buildVarsNamespaceSeeds(expr),
                ...buildEnvVarSeeds(envVars, expr === 'vars' ? '' : varsMatch.typed, expr),
                ...buildDirectGlobalVarSeeds(
                  workspaceVars,
                  expr === 'vars' ? '' : varsMatch.typed,
                  expr,
                  envKeys,
                ),
              ]
        if (!seeds.length) return { incomplete: true, suggestions: [] }
        const r = typedReplaceRange(position.lineNumber, position.column, varsMatch.typed)
        return {
          incomplete: true,
          suggestions: seeds.map((s) => ({
            ...s,
            kind: seedKindToMonaco(s.kind),
            range: new monacoRef!.Range(
              r.startLineNumber,
              r.startColumn,
              r.endLineNumber,
              r.endColumn,
            ),
          })),
        }
      }

      const rootVarItems = buildRootTemplateVarSeeds(
        envVars,
        workspaceVars,
        interfaceCaps,
        expr,
      ).map((s) => ({
        ...s,
        kind: seedKindToMonaco(s.kind),
        range,
      }))

      const functions = await ensureFunctions()
      const builtinFnItems = functions
        .filter((f) => !f.name.startsWith('faker.'))
        .map((f) => ({
          label: fnNameOf(f),
          kind: monacoRef!.languages.CompletionItemKind.Function,
          insertText: INSERTABLE.test(f.name)
            ? f.signature.includes('(')
              ? `${f.name}($0)`
              : f.name
            : fnNameOf(f),
          insertTextRules: monacoRef!.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          detail: `${fnSignatureOf(f)} -> ${f.returns}`,
          documentation: {
            value: fnDescriptionOf(f) + '\n\n' + tr('tplProvider.examplePrefix') + f.example + '`',
          },
          sortText: `20_${f.name}`,
          range,
        }))
      const fakerFnItems = functions
        .filter((f) => f.name.startsWith('faker.'))
        .map((f) => ({
          label: fnNameOf(f),
          kind: monacoRef!.languages.CompletionItemKind.Function,
          insertText: INSERTABLE.test(f.name)
            ? f.signature.includes('(')
              ? `${f.name}($0)`
              : f.name
            : fnNameOf(f),
          insertTextRules: monacoRef!.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          detail: `${fnSignatureOf(f)} -> ${f.returns}`,
          documentation: {
            value: fnDescriptionOf(f) + '\n\n' + tr('tplProvider.examplePrefix') + f.example + '`',
          },
          sortText: `30_${f.name}`,
          range,
        }))
      const varItems = CTX_VARS.map((v) => ({
        label: v.label,
        kind: monacoRef!.languages.CompletionItemKind.Variable,
        insertText: v.insertText,
        detail: tr(v.detailKey),
        sortText: v.sortText,
        ...(v.triggerSuggest
          ? { command: { id: 'editor.action.triggerSuggest', title: 'Trigger Suggest' } }
          : {}),
        range,
      }))
      return {
        incomplete: true,
        suggestions: [...rootVarItems, ...varItems, ...builtinFnItems, ...fakerFnItems],
      }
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
        if (dollarKey && DIRECTIVE_DOCS[dollarKey]) {
          const d = DIRECTIVE_DOCS[dollarKey]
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
        const fn = functions.find((f) => f.name === token)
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

        const ctx = CTX_VARS.find((v) => v.label.replace(/\.$/, '') === token)
        if (ctx) {
          return { contents: [{ value: `**${ctx.label}** — ${tr(ctx.detailKey)}` }] }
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

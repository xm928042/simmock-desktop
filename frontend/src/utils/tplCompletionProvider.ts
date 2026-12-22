import type * as MonacoType from 'monaco-editor/esm/vs/editor/editor.api'
import {
  buildEnvVarSeeds,
  buildGlobalVarSeeds,
  buildInterfaceVarSeeds,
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
const INSERTABLE = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/

let monacoRef: typeof MonacoType | null = null
let _completionRegistered = false
let _hoverRegistered = false
let _completionDisposable: MonacoType.IDisposable | null = null
let _hoverDisposable: MonacoType.IDisposable | null = null
let _deps: TplCompletionDeps | null = null

let _functionsCache: FunctionMeta[] | null = null
let _functionsPromise: Promise<FunctionMeta[]> | null = null

let envVars: EnvVarMeta[] = []
let workspaceVars: BankVarMeta[] = []
let interfaceCaps: string[] = []

export interface TplCompletionDeps {
  loadFunctions: () => Promise<FunctionMeta[]>
}

const CTX_VARS = [
  { label: 'vars', detailKey: 'tplProvider.ctxVars' },
  { label: 'request', detailKey: 'tplProvider.ctxRequest' },
  { label: 'path', detailKey: 'tplProvider.ctxPath' },
  { label: 'faker', detailKey: 'tplProvider.ctxFaker' },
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
  _completionDisposable?.dispose()
  _hoverDisposable?.dispose()
  _completionDisposable = null
  _hoverDisposable = null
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

  _completionDisposable = m.languages.registerCompletionItemProvider(LANG_ID, {
    triggerCharacters: ['.', '$', '{'],
    async provideCompletionItems(model, position) {
      const line = model.getLineContent(position.lineNumber)
      const prefix = line.slice(0, position.column - 1)
      const lastOpen = prefix.lastIndexOf('${')
      const lastClose = prefix.lastIndexOf('}')
      if (lastOpen < 0 || lastOpen < lastClose) return { suggestions: [] }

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
        const seeds =
          varsMatch.level === 'members'
            ? varsMatch.ns === 'interface'
              ? buildInterfaceVarSeeds(interfaceCaps, varsMatch.typed)
              : buildGlobalVarSeeds(workspaceVars, varsMatch.typed)
            : [
                ...buildVarsNamespaceSeeds(expr),
                ...buildEnvVarSeeds(envVars, expr === 'vars' ? '' : varsMatch.typed),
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

      const functions = await ensureFunctions()
      const fnItems = functions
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
          range,
        }))
      const varItems = CTX_VARS.map((v) => ({
        label: v.label,
        kind: monacoRef!.languages.CompletionItemKind.Variable,
        insertText: v.label,
        detail: tr(v.detailKey),
        range,
      }))
      return { incomplete: true, suggestions: [...fnItems, ...varItems] }
    },
  })

  if (!_hoverRegistered) {
    _hoverRegistered = true
    _hoverDisposable = m.languages.registerHoverProvider(LANG_ID, {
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

        const ctx = CTX_VARS.find((v) => v.label === token)
        if (ctx) {
          return { contents: [{ value: `**${ctx.label}** — ${tr(ctx.detailKey)}` }] }
        }
        return null
      },
    })
  }

  return true
}

import type { FunctionMeta } from './fnText.ts'

export type VarSuggestionKind = 'env' | 'global' | 'interface' | 'context' | 'faker' | 'function' | 'preset'
export type VarSuggestMode = 'request' | 'mock'

export interface VarSuggestEnvEntry {
  key: string
  envName?: string
  valuePreview?: string | null
  isSecret?: boolean
}

export interface VarSuggestBankEntry {
  name: string
  description?: string | null
  valuePreview?: string | null
  isSecret?: boolean
}

export interface VarSuggestContext {
  mode: VarSuggestMode
  envVars: VarSuggestEnvEntry[]
  globalVars: VarSuggestBankEntry[]
  interfaceVars: VarSuggestBankEntry[]
  functions: FunctionMeta[]
  locale?: string
}

export interface VarSuggestionItem {
  id: string
  label: string
  insertText: string
  kind: VarSuggestionKind
  detail?: string
  signature?: string
  isSecret?: boolean
  hasArgs?: boolean
  keepOpen?: boolean
  /** For static non-template presets (e.g. common HTTP headers or content types). */
  isPreset?: boolean
}

export interface VarSpan {
  open: number
  innerStart: number
  innerEnd: number
  end: number
  inner: string
  closed: boolean
}

export interface ResolvedVarPreview {
  expr: string
  kind: 'env' | 'global' | 'interface' | 'context' | 'faker' | 'function' | 'unknown'
  sourceLabel?: string
  value?: string | null
  isSecret?: boolean
  detail?: string
}

export const REQUEST_CONTEXT_PROPS: ReadonlyArray<{ name: string; zh: string; en: string }> = [
  { name: 'method', zh: 'HTTP 请求方法', en: 'HTTP request method' },
  { name: 'path', zh: '请求路径', en: 'Request path' },
  { name: 'headers', zh: '请求头字典', en: 'Request headers map' },
  { name: 'query', zh: '查询参数字典', en: 'Query parameters map' },
  { name: 'path_params', zh: '路径参数字典', en: 'Path parameters map' },
  { name: 'body', zh: '解析后的请求体', en: 'Parsed request body' },
  { name: 'raw_body', zh: '原始请求体文本', en: 'Raw request body text' },
  { name: 'form', zh: '表单字段字典', en: 'Form fields map' },
  { name: 'client_ip', zh: '客户端 IP 地址', en: 'Client IP address' },
]

const MAX_SUGGESTIONS = 40
const BRACED_FRAGMENT_RE = /\$\{([\p{ID_Start}_$][\p{ID_Continue}$.]*)?$/u
const BARE_DOLLAR_FRAGMENT_RE = /(^|[^$])\$([\p{ID_Start}_][\p{ID_Continue}$.]*)?$/u

/**
 * Checks whether the caret sits inside an unclosed `${...` fragment or bare `$...` trigger
 * (excluding escaped `$$`, prices like `$100`, and trailing whitespace like `$ `).
 * Returns the typed inner fragment (may be empty string right after `$` or `${`), or `null`.
 */
export function typedTemplateFragment(beforeCaret: string): string | null {
  const src = beforeCaret || ''
  const braced = BRACED_FRAGMENT_RE.exec(src)
  if (braced) return braced[1] ?? ''
  const bare = BARE_DOLLAR_FRAGMENT_RE.exec(src)
  if (bare) return bare[2] ?? ''
  return null
}

/**
 * Auto-closes `${` into `${|}` when a single `{` is typed immediately after `$`.
 * Returns `null` on backspace, deletion, multi-char paste, or when `}` already follows caret.
 */
export function autoCloseTemplateBrace(
  prevText: string,
  nextText: string,
  caretAfterInput: number,
): { text: string; caret: number } | null {
  const prev = prevText || ''
  const next = nextText || ''
  if (next.length !== prev.length + 1) return null
  if (!Number.isFinite(caretAfterInput) || caretAfterInput < 2 || caretAfterInput > next.length) {
    return null
  }
  if (next[caretAfterInput - 1] !== '{' || next[caretAfterInput - 2] !== '$') return null
  if (prev.slice(0, caretAfterInput - 1) !== next.slice(0, caretAfterInput - 1)) return null
  if (prev.slice(caretAfterInput - 1) !== next.slice(caretAfterInput)) return null
  if (next[caretAfterInput] === '}') return null
  return {
    text: next.slice(0, caretAfterInput) + '}' + next.slice(caretAfterInput),
    caret: caretAfterInput,
  }
}

function localizedDoc(zh: string, en: string | undefined, locale: string | undefined): string {
  if (locale?.toLowerCase().startsWith('en') && en && en.trim()) {
    return en
  }
  return zh
}

function fnHasArgs(signature: string): boolean {
  const match = /\(([^)]*)\)/.exec(signature)
  return Boolean(match && match[1].trim().length > 0)
}

function fnCallInsertText(fn: FunctionMeta): string {
  const base = fn.name.trim()
  if (fn.signature.includes('(')) {
    return `${base}()`
  }
  return base
}

function scoreMatch(candidate: string, needleLower: string): number {
  if (!needleLower) return 1
  const lower = candidate.toLowerCase()
  if (lower === needleLower) return 0
  if (lower.startsWith(needleLower)) return 1
  if (lower.includes(needleLower)) return 2
  return -1
}

function sortAndSlice(items: VarSuggestionItem[], needleLower: string): VarSuggestionItem[] {
  const seen = new Set<string>()
  const scored: Array<{ item: VarSuggestionItem; score: number; order: number }> = []
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (seen.has(item.id)) continue
    seen.add(item.id)
    const labelScore = scoreMatch(item.label, needleLower)
    const insertScore = scoreMatch(item.insertText, needleLower)
    const best =
      labelScore >= 0 && insertScore >= 0
        ? Math.min(labelScore, insertScore)
        : labelScore >= 0
          ? labelScore
          : insertScore
    if (best < 0) continue
    scored.push({ item, score: best, order: i })
  }
  scored.sort((a, b) => a.score - b.score || a.order - b.order)
  return scored.slice(0, MAX_SUGGESTIONS).map((entry) => entry.item)
}

function buildEnvItems(ctx: VarSuggestContext): VarSuggestionItem[] {
  return ctx.envVars.map((v) => ({
    id: `env:vars.${v.key}`,
    label: `vars.${v.key}`,
    insertText: `vars.${v.key}`,
    kind: 'env',
    detail: v.isSecret ? v.envName : (v.valuePreview ?? v.envName),
    isSecret: Boolean(v.isSecret),
  }))
}

function buildGlobalItems(ctx: VarSuggestContext, useGlobalNamespace: boolean): VarSuggestionItem[] {
  const prefix = useGlobalNamespace ? 'vars.global.' : 'vars.'
  return ctx.globalVars.map((v) => ({
    id: `global:${prefix}${v.name}`,
    label: `${prefix}${v.name}`,
    insertText: `${prefix}${v.name}`,
    kind: 'global',
    detail: v.isSecret ? v.description ?? undefined : (v.description || v.valuePreview || undefined),
    isSecret: Boolean(v.isSecret),
  }))
}

function buildInterfaceItems(
  ctx: VarSuggestContext,
  useInterfaceNamespace: boolean,
): VarSuggestionItem[] {
  const prefix = useInterfaceNamespace ? 'vars.interface.' : 'vars.'
  return ctx.interfaceVars.map((v) => ({
    id: `interface:${prefix}${v.name}`,
    label: `${prefix}${v.name}`,
    insertText: `${prefix}${v.name}`,
    kind: 'interface',
    detail: v.isSecret ? v.description ?? undefined : (v.description || v.valuePreview || undefined),
    isSecret: Boolean(v.isSecret),
  }))
}

function buildContextNamespaces(ctx: VarSuggestContext): VarSuggestionItem[] {
  const isEn = ctx.locale?.toLowerCase().startsWith('en')
  return [
    {
      id: 'ctx:vars.',
      label: 'vars.',
      insertText: 'vars.',
      kind: 'context',
      detail: isEn ? 'Environment & Data Bank variables' : '环境变量与数据银行变量',
      keepOpen: true,
    },
    {
      id: 'ctx:request.',
      label: 'request.',
      insertText: 'request.',
      kind: 'context',
      detail: isEn ? 'Current request context' : '当前请求上下文',
      keepOpen: true,
    },
    {
      id: 'ctx:path',
      label: 'path',
      insertText: 'path',
      kind: 'context',
      detail: isEn ? 'Route path parameters' : '路由路径参数集合',
    },
    {
      id: 'ctx:faker.',
      label: 'faker.',
      insertText: 'faker.',
      kind: 'context',
      detail: isEn ? 'Faker random data generators' : 'Faker 随机数据生成器',
      keepOpen: true,
    },
  ]
}

function buildRequestPropItems(ctx: VarSuggestContext): VarSuggestionItem[] {
  return REQUEST_CONTEXT_PROPS.map((prop) => ({
    id: `req:request.${prop.name}`,
    label: `request.${prop.name}`,
    insertText: `request.${prop.name}`,
    kind: 'context',
    detail: localizedDoc(prop.zh, prop.en, ctx.locale),
  }))
}

function buildBuiltinFnItems(ctx: VarSuggestContext): VarSuggestionItem[] {
  return ctx.functions
    .filter((fn) => !fn.name.startsWith('faker.') && /^[A-Za-z_][\w.]*$/.test(fn.name))
    .map((fn) => ({
      id: `fn:${fn.name}`,
      label: fn.name,
      insertText: fnCallInsertText(fn),
      kind: 'function',
      signature: fn.signature,
      detail: localizedDoc(fn.description, fn.description_en, ctx.locale),
      hasArgs: fnHasArgs(fn.signature),
    }))
}

function buildFakerFnItems(ctx: VarSuggestContext): VarSuggestionItem[] {
  return ctx.functions
    .filter((fn) => fn.name.startsWith('faker.') && /^[A-Za-z_][\w.]*$/.test(fn.name))
    .map((fn) => ({
      id: `faker:${fn.name}`,
      label: fn.name,
      insertText: fnCallInsertText(fn),
      kind: 'faker',
      signature: fn.signature,
      detail: localizedDoc(fn.description, fn.description_en, ctx.locale),
      hasArgs: fnHasArgs(fn.signature),
    }))
}

/**
 * Builds ranked completion candidates for the typed fragment inside `${...}`.
 */
export function buildVarSuggestions(typed: string, ctx: VarSuggestContext): VarSuggestionItem[] {
  const query = (typed || '').trim()
  const lower = query.toLowerCase()

  if (lower.startsWith('request.')) {
    const suffix = lower.slice('request.'.length)
    const items = buildRequestPropItems(ctx)
    return sortAndSlice(items, suffix)
  }

  if (lower.startsWith('faker.')) {
    const suffix = lower.slice('faker.'.length)
    const items = buildFakerFnItems(ctx)
    return sortAndSlice(items, suffix)
  }

  if (lower.startsWith('vars.global.')) {
    const suffix = lower.slice('vars.global.'.length)
    return sortAndSlice(buildGlobalItems(ctx, true), suffix)
  }

  if (lower.startsWith('vars.interface.')) {
    const suffix = lower.slice('vars.interface.'.length)
    return sortAndSlice(buildInterfaceItems(ctx, true), suffix)
  }

  if (lower.startsWith('vars.')) {
    const suffix = lower.slice('vars.'.length)
    const isEn = ctx.locale?.toLowerCase().startsWith('en')
    const nsItems: VarSuggestionItem[] = [
      {
        id: 'ns:vars.global.',
        label: 'vars.global.',
        insertText: 'vars.global.',
        kind: 'context',
        detail: isEn ? 'Global Data Bank namespace' : '数据银行全局变量命名空间',
        keepOpen: true,
      },
      {
        id: 'ns:vars.interface.',
        label: 'vars.interface.',
        insertText: 'vars.interface.',
        kind: 'context',
        detail: isEn ? 'API / extracted variable namespace' : '接口级 / 提取变量命名空间',
        keepOpen: true,
      },
    ]

    const envItems = buildEnvItems(ctx)
    const globalItems =
      ctx.mode === 'mock'
        ? [...buildGlobalItems(ctx, true), ...buildGlobalItems(ctx, false)]
        : [...buildGlobalItems(ctx, false), ...buildGlobalItems(ctx, true)]
    const interfaceItems =
      ctx.mode === 'mock'
        ? [...buildInterfaceItems(ctx, true), ...buildInterfaceItems(ctx, false)]
        : [...buildInterfaceItems(ctx, false), ...buildInterfaceItems(ctx, true)]

    const ordered =
      ctx.mode === 'mock'
        ? [...globalItems, ...interfaceItems, ...nsItems, ...envItems]
        : [...envItems, ...interfaceItems, ...globalItems, ...nsItems]

    return sortAndSlice(ordered, suffix)
  }

  const envItems = buildEnvItems(ctx)
  const interfaceItems = buildInterfaceItems(ctx, ctx.mode === 'mock')
  const globalItems = buildGlobalItems(ctx, ctx.mode === 'mock')
  const ctxItems = buildContextNamespaces(ctx)
  const fnItems = buildBuiltinFnItems(ctx)
  const fakerItems = buildFakerFnItems(ctx)

  const ordered =
    ctx.mode === 'mock'
      ? [...globalItems, ...interfaceItems, ...envItems, ...ctxItems, ...fnItems, ...fakerItems]
      : [...envItems, ...interfaceItems, ...globalItems, ...ctxItems, ...fnItems, ...fakerItems]

  return sortAndSlice(ordered, lower)
}

/**
 * Resolves static non-template suggestions (e.g., common HTTP header names or Content-Type values).
 */
export function resolveStaticSuggestions(value: string, candidates: string[]): VarSuggestionItem[] {
  if (!candidates.length) return []
  const needle = (value || '').trim().toLowerCase()
  const items: VarSuggestionItem[] = candidates
    .map((candidate) => candidate.trim())
    .filter((candidate) => candidate.length > 0)
    .map((candidate) => ({
      id: `preset:${candidate}`,
      label: candidate,
      insertText: candidate,
      kind: 'preset' as const,
      isPreset: true,
    }))
  const matched = sortAndSlice(items, needle)
  if (matched.length === 1 && needle && matched[0].label.toLowerCase() === needle) {
    return []
  }
  return matched
}

function hasEvenUnescapedDoubleQuotes(slice: string): boolean {
  let count = 0
  let escaped = false
  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '"') count += 1
  }
  return count % 2 === 0
}

function findTemplateReplaceEnd(src: string, openIdx: number, tailStart: number): number {
  if (src[tailStart] === '}') return tailStart + 1
  let braceDepth = 0
  for (let j = tailStart; j < src.length; j += 1) {
    const ch = src[j]
    if (ch === '\n' || ch === '\r') break
    if (ch === '$' && src[j + 1] === '{') break
    if (ch === '{') {
      braceDepth += 1
      continue
    }
    if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1
        continue
      }
      if (hasEvenUnescapedDoubleQuotes(src.slice(openIdx + 2, j))) {
        return j + 1
      }
      break
    }
  }
  return tailStart
}

/**
 * Inserts a selected template suggestion into `text` at `[caret, selectionEnd)`.
 * Replaces the full `${...}` expression (including any trailing old tokens and closing `}`
 * on the same line before another `${`), while never swallowing an outer JSON `}`.
 */
export function insertSuggestion(
  text: string,
  caret: number,
  item: Pick<VarSuggestionItem, 'insertText' | 'hasArgs' | 'keepOpen'> | string,
  selectionEnd?: number,
): { text: string; caret: number; reopenSuggest: boolean } {
  const src = text || ''
  const at = Math.max(0, Math.min(Number.isFinite(caret) ? caret : src.length, src.length))
  const rawEnd = selectionEnd === undefined || !Number.isFinite(selectionEnd) ? at : selectionEnd
  const selEnd = Math.max(at, Math.min(rawEnd, src.length))
  const before = src.slice(0, at)

  const insertText = typeof item === 'string' ? item : item.insertText
  const hasArgs = typeof item === 'string' ? false : Boolean(item.hasArgs)
  const keepOpen = typeof item === 'string' ? insertText.endsWith('.') : Boolean(item.keepOpen)

  const braced = BRACED_FRAGMENT_RE.exec(before)
  const bare = braced ? null : BARE_DOLLAR_FRAGMENT_RE.exec(before)
  const start = braced ? braced.index : bare ? bare.index + bare[1].length : at
  const replaceEnd = braced ? findTemplateReplaceEnd(src, start, selEnd) : selEnd
  const inserted = `\${${insertText}}`
  const nextText = src.slice(0, start) + inserted + src.slice(replaceEnd)

  if (keepOpen) {
    return {
      text: nextText,
      caret: start + 2 + insertText.length,
      reopenSuggest: true,
    }
  }

  if (hasArgs && insertText.endsWith('()')) {
    return {
      text: nextText,
      caret: start + 2 + insertText.length - 1,
      reopenSuggest: false,
    }
  }

  return {
    text: nextText,
    caret: start + inserted.length,
    reopenSuggest: false,
  }
}

/**
 * Scans all `${...}` spans (closed or unclosed) inside `text`.
 */
export function scanVarSpans(text: string): VarSpan[] {
  const src = text || ''
  const spans: VarSpan[] = []
  let i = 0
  while (i < src.length) {
    const open = src.indexOf('${', i)
    if (open < 0) break
    const innerStart = open + 2
    const close = src.indexOf('}', innerStart)
    if (close < 0) {
      spans.push({
        open,
        innerStart,
        innerEnd: src.length,
        end: src.length,
        inner: src.slice(innerStart),
        closed: false,
      })
      break
    }
    spans.push({
      open,
      innerStart,
      innerEnd: close,
      end: close + 1,
      inner: src.slice(innerStart, close),
      closed: true,
    })
    i = close + 1
  }
  return spans
}

export function findVarSpanAtOffset(text: string, offset: number): VarSpan | null {
  const spans = scanVarSpans(text)
  return spans.find((span) => offset >= span.open && offset <= span.end) ?? null
}

/**
 * Resolves metadata preview for a single `${inner}` expression without exposing secrets.
 */
export function resolveVarPreview(inner: string, ctx: VarSuggestContext): ResolvedVarPreview {
  const expr = (inner || '').trim()
  if (!expr) {
    return { expr, kind: 'unknown' }
  }

  if (expr.startsWith('vars.global.')) {
    const name = expr.slice('vars.global.'.length)
    const hit = ctx.globalVars.find((v) => v.name === name)
    if (!hit) return { expr, kind: 'unknown' }
    return {
      expr,
      kind: 'global',
      isSecret: Boolean(hit.isSecret),
      value: hit.isSecret ? null : (hit.valuePreview ?? null),
      detail: hit.description ?? undefined,
    }
  }

  if (expr.startsWith('vars.interface.')) {
    const name = expr.slice('vars.interface.'.length)
    const hit = ctx.interfaceVars.find((v) => v.name === name)
    if (!hit) return { expr, kind: 'unknown' }
    return {
      expr,
      kind: 'interface',
      isSecret: Boolean(hit.isSecret),
      value: hit.isSecret ? null : (hit.valuePreview ?? null),
      detail: hit.description ?? undefined,
    }
  }

  if (expr.startsWith('vars.')) {
    const key = expr.slice('vars.'.length)
    const envHit = ctx.envVars.find((v) => v.key === key)
    if (envHit) {
      return {
        expr,
        kind: 'env',
        sourceLabel: envHit.envName,
        isSecret: Boolean(envHit.isSecret),
        value: envHit.isSecret ? null : (envHit.valuePreview ?? null),
      }
    }
    const ifaceHit = ctx.interfaceVars.find((v) => v.name === key)
    if (ifaceHit) {
      return {
        expr,
        kind: 'interface',
        isSecret: Boolean(ifaceHit.isSecret),
        value: ifaceHit.isSecret ? null : (ifaceHit.valuePreview ?? null),
        detail: ifaceHit.description ?? undefined,
      }
    }
    const globalHit = ctx.globalVars.find((v) => v.name === key)
    if (globalHit) {
      return {
        expr,
        kind: 'global',
        isSecret: Boolean(globalHit.isSecret),
        value: globalHit.isSecret ? null : (globalHit.valuePreview ?? null),
        detail: globalHit.description ?? undefined,
      }
    }
    return { expr, kind: 'unknown' }
  }

  if (expr === 'path' || expr.startsWith('path.') || expr === 'request' || expr.startsWith('request.')) {
    return { expr, kind: 'context' }
  }

  const fnName = /^[A-Za-z_][\w.]*/.exec(expr)?.[0] ?? ''
  if (fnName) {
    const fnHit = ctx.functions.find((f) => f.name === fnName)
    if (fnHit) {
      return {
        expr,
        kind: fnName.startsWith('faker.') ? 'faker' : 'function',
        detail: localizedDoc(fnHit.description, fnHit.description_en, ctx.locale),
      }
    }
  }

  return { expr, kind: 'unknown' }
}

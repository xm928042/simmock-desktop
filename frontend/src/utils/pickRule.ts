import { i18n } from '../i18n/index.ts'

const tr = (key: string, named?: Record<string, unknown>): string =>
  i18n.global.t(key, named ?? {}) as string

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/

export type JsonPathSeg = { seg: string; isArr: boolean }

export function toJsonPath(segments: JsonPathSeg[]): string {
  if (!segments.length) return '$'
  let out = '$'
  for (const { seg, isArr } of segments) {
    if (isArr) {
      out += `[${seg}]`
    } else if (IDENT.test(seg)) {
      out += `.${seg}`
    } else {
      out += `['${seg.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`
    }
  }
  return out
}

export function renderedToSourceOffsets(rendered: string, original: string): number[] {
  const hasQuotes = rendered.startsWith('"') && rendered.endsWith('"') && rendered.length >= 2
  const body = hasQuotes ? rendered.slice(1, -1) : rendered
  const map: number[] = [0]
  let o = 0
  let r = 0
  const n = body.length
  while (r < n) {
    if (body[r] === '\\' && r + 1 < n) {
      if (body[r + 1] === 'u') {
        for (let k = 0; k < 6; k++) map.push(o)
        o += 1
        r += 6
        continue
      }
      map.push(o)
      map.push(o)
      o += 1
      r += 2
      continue
    }
    map.push(o)
    o += 1
    r += 1
  }
  while (map.length < rendered.length) map.push(o)
  return map.slice(0, rendered.length)
}

export const MAX_CAPTURE_PATTERN_LEN = 8_000
const CTRL_ESC: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' }

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/\n\r\t]/g, (c) => CTRL_ESC[c] ?? `\\${c}`)
}

export interface SynthRegex {
  regex: string
  shape: 'pair' | 'literal'
  key?: string
}

const PAIR_SEL = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*(.+?)\s*[,}\]]?\s*$/

export function synthRegexFromSelection(sel: string): SynthRegex {
  if (!sel) throw new Error(tr('pickRule.selEmpty'))
  if (sel.length > MAX_CAPTURE_PATTERN_LEN) {
    throw new Error(tr('pickRule.selTooLong', { max: MAX_CAPTURE_PATTERN_LEN }))
  }
  const m = PAIR_SEL.exec(sel)
  if (m) {
    const key = m[1]
    const value = m[2]
    const tail =
      value.length >= 2 && value.startsWith('"') && value.endsWith('"')
        ? '"([^"]*)"'
        : '([^\\s,}\\]]+)'
    const regex = `${escapeRegex(key)}\\s*:\\s*${tail}`
    if (regex.length > MAX_CAPTURE_PATTERN_LEN) {
      throw new Error(tr('pickRule.selTooLong', { max: MAX_CAPTURE_PATTERN_LEN }))
    }
    let bare = key
    if (bare.length >= 2 && bare.startsWith('"') && bare.endsWith('"')) bare = bare.slice(1, -1)
    return { regex, shape: 'pair', key: bare }
  }
  const regex = `(${escapeRegex(sel)})`
  if (regex.length > MAX_CAPTURE_PATTERN_LEN) {
    throw new Error(tr('pickRule.selTooLong', { max: MAX_CAPTURE_PATTERN_LEN }))
  }
  return { regex, shape: 'literal' }
}

export function escapeLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\ ]/g, '\\$&')
}

export function charClassFor(sel: string): string {
  if (!sel) return ''
  if (/^[A-Za-z0-9]+$/.test(sel)) return '[A-Za-z0-9]+'
  if (/^[\w\-=.]+$/.test(sel)) return '[\\w\\-\\.=]+'
  return escapeLiteral(sel)
}

export function sameClassRun(
  value: string,
  selStart: number,
  selected: string,
): { start: number; end: number } | null {
  if (!selected) return null
  if (!Number.isInteger(selStart) || selStart < 0) return null
  if (selStart + selected.length > value.length) return null
  if (value.slice(selStart, selStart + selected.length) !== selected) return null
  let cls: RegExp | null
  if (/^[A-Za-z0-9]+$/.test(selected)) cls = /[A-Za-z0-9]/
  else if (/^[\w\-=.]+$/.test(selected)) cls = /[A-Za-z0-9_\-.=]/
  else cls = null
  const end0 = selStart + selected.length
  if (!cls) return { start: selStart, end: end0 }
  let start = selStart
  let end = end0
  while (start > 0 && cls.test(value[start - 1])) start -= 1
  while (end < value.length && cls.test(value[end])) end += 1
  return { start, end }
}

export type DeriveMode = 'shape' | 'literal'

export interface DerivedRegex {
  prefix: string
  suffix: string
  regex: string
  expected: string
  mode: DeriveMode
}

export type VerifyOutcome = { ok: true } | { ok: false; reason: string; actual: string }

export function deriveSubstringRegex(
  value: string,
  selStart: number,
  selected: string,
  mode: DeriveMode = 'shape',
): DerivedRegex | null {
  if (!selected) return null
  if (!Number.isInteger(selStart) || selStart < 0) return null
  if (selStart + selected.length > value.length) return null
  if (value.slice(selStart, selStart + selected.length) !== selected) return null
  let a = selStart
  let b = selStart + selected.length
  if (mode === 'shape') {
    const run = sameClassRun(value, selStart, selected)
    if (!run) return null
    a = run.start
    b = run.end
  }
  const prefix = value.slice(0, a)
  const suffix = value.slice(b)
  const fold = (s: string): string => escapeLiteral(s).replace(/(?:\\ |\s)+/g, '\\s+')
  const inner = mode === 'shape' ? charClassFor(value.slice(a, b)) : fold(value.slice(a, b))
  const regex = '^' + fold(prefix) + '(' + inner + ')' + fold(suffix) + '$'
  return { prefix, suffix, regex, expected: value.slice(a, b), mode }
}

export function verifyDerived(value: string, d: DerivedRegex): VerifyOutcome {
  if (!d.regex.trim()) {
    return { ok: false, reason: tr('pickRule.verifyEmpty'), actual: '' }
  }
  let rx: RegExp
  try {
    rx = new RegExp(d.regex)
  } catch {
    return { ok: false, reason: tr('pickRule.verifySyntax'), actual: '' }
  }
  let m: RegExpExecArray | null
  try {
    m = rx.exec(value)
  } catch {
    return { ok: false, reason: tr('pickRule.verifyTooDeep'), actual: '' }
  }
  if (m === null) {
    return { ok: false, reason: tr('pickRule.verifyNoMatch'), actual: '' }
  }
  const got = m.length > 1 ? m[1] : m[0]
  if (got !== d.expected) {
    return { ok: false, reason: tr('pickRule.verifyMismatch', { got }), actual: got }
  }
  return { ok: true }
}

export interface TruncationGateInput {
  explicit: boolean
  textLength: number
  maxLen: number
  renderSliced: boolean
}

export function truncationBlocksDrag(input: TruncationGateInput): boolean {
  if (input.explicit) return true
  return input.textLength > input.maxLen && input.renderSliced
}

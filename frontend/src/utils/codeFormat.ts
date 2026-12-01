import { i18n } from '../i18n/index.ts'

export type KeywordPredicate = (word: string) => boolean
export type SqlFormatOutcome = { ok: true; text: string } | { ok: false; error: string }
export type CodeFormatKind = 'json' | 'xml' | 'html' | 'text' | 'sql'

export interface FormatResult {
  text: string
  message: string
  level: 'success' | 'warning'
}

export function isBareNumber(s: string): boolean {
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s.trim())
}

export interface FormatHelpers {
  prettyJson: (s: string) => string
  formatXml?: (s: string) => string
  formatSql?: (sql: string, keyword?: KeywordPredicate) => SqlFormatOutcome
}

const tr = (key: string, named?: Record<string, unknown>): string =>
  i18n.global.t(key, named ?? {}) as string

export function formatCodeText(
  input: string,
  kind: CodeFormatKind,
  helpers: FormatHelpers,
): FormatResult {
  const body = input ?? ''
  if (!body.trim()) {
    return { text: body, message: tr('codeFormat.empty'), level: 'warning' }
  }
  try {
    if (kind === 'json') {
      if (isBareNumber(body)) {
        return {
          text: body.trim(),
          message: tr('codeFormat.done'),
          level: 'success',
        }
      }
      try {
        JSON.parse(body.trim())
        return {
          text: helpers.prettyJson(body.trim()),
          message: tr('codeFormat.done'),
          level: 'success',
        }
      } catch {
        return {
          text: body.trim(),
          message: tr('codeFormat.done'),
          level: 'success',
        }
      }
    }
    if ((kind === 'xml' || kind === 'html') && helpers.formatXml) {
      return {
        text: helpers.formatXml(body),
        message: tr('codeFormat.done'),
        level: 'success',
      }
    }
    if (kind === 'sql' && helpers.formatSql) {
      const r = helpers.formatSql(body)
      if (!r.ok) {
        return { text: body, message: r.error, level: 'warning' }
      }
      return { text: r.text, message: tr('codeFormat.done'), level: 'success' }
    }
    return {
      text: body.trim(),
      message: tr('codeFormat.done'),
      level: 'success',
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return { text: body, message: tr('codeFormat.failed', { msg }), level: 'warning' }
  }
}

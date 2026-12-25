import type { BilingualError, DesktopHostError } from '../types/host.ts'

export type HostErrorLocale = 'zh-CN' | 'en-US'

export interface PortInUseMatch {
  port: number | null
}

export interface LocalMockNotRunningContext {
  hasActiveWorkspace: boolean
  mockRunning: boolean
  expectedMockPort: number | null
  requestUrl: string | null | undefined
}

export interface LocalMockNotRunningMatch {
  port: number
}

const SECRET_LEAK_ERROR_CODES = new Set<string>([
  'protocol.secret_leak_detected',
  'protocol.secret_plaintext_forbidden',
  'desktop.secret_leak_detected',
  'desktop.request_secret_plaintext_forbidden',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isDesktopHostError(value: unknown): value is DesktopHostError {
  if (!isRecord(value)) return false
  return (
    typeof value.code === 'string' &&
    typeof value.message_zh === 'string' &&
    typeof value.message_en === 'string'
  )
}

export function isBilingualError(value: unknown): value is BilingualError {
  if (!isRecord(value)) return false
  return (
    typeof value.code === 'string' &&
    typeof value.zh === 'string' &&
    typeof value.en === 'string'
  )
}

function normalizeBilingualError(err: BilingualError): DesktopHostError {
  const code = err.code.trim() || 'desktop.unknown_error'
  const zh = err.zh.trim()
  const en = err.en.trim()
  return {
    code,
    message_zh: zh || en || '发生未知错误',
    message_en: en || zh || 'Unknown error',
  }
}

function tryParseJsonError(raw: string): DesktopHostError | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isDesktopHostError(parsed)) {
      return normalizeDesktopHostError(parsed)
    }
    if (isBilingualError(parsed)) {
      return normalizeBilingualError(parsed)
    }
  } catch {
    // Plain text error message; fall through.
  }
  return null
}

function normalizeDesktopHostError(err: DesktopHostError): DesktopHostError {
  const zh = err.message_zh.trim()
  const en = err.message_en.trim()
  const normalized: DesktopHostError = {
    code: err.code.trim() || 'desktop.unknown_error',
    message_zh: zh || en || '发生未知错误',
    message_en: en || zh || 'Unknown error',
  }
  if (typeof err.details === 'string' && err.details.trim().length > 0) {
    normalized.details = err.details
  }
  return normalized
}

export function parseHostError(err: unknown): DesktopHostError {
  if (isDesktopHostError(err)) {
    return normalizeDesktopHostError(err)
  }

  if (isBilingualError(err)) {
    return normalizeBilingualError(err)
  }

  if (err instanceof Error) {
    const fromJson = tryParseJsonError(err.message)
    if (fromJson) return fromJson

    const nestedCause = (err as { cause?: unknown }).cause
    if (isDesktopHostError(nestedCause)) {
      return normalizeDesktopHostError(nestedCause)
    }
    if (isBilingualError(nestedCause)) {
      return normalizeBilingualError(nestedCause)
    }

    const msg = err.message.trim()
    return {
      code: 'desktop.unknown_error',
      message_zh: msg || '发生未知错误',
      message_en: msg || 'Unknown error',
    }
  }

  if (typeof err === 'string') {
    const fromJson = tryParseJsonError(err)
    if (fromJson) return fromJson
    const trimmed = err.trim()
    return {
      code: 'desktop.unknown_error',
      message_zh: trimmed || '发生未知错误',
      message_en: trimmed || 'Unknown error',
    }
  }

  if (isRecord(err)) {
    if (isDesktopHostError(err.error)) {
      return normalizeDesktopHostError(err.error)
    }
    if (isBilingualError(err.error)) {
      return normalizeBilingualError(err.error)
    }
    if (typeof err.message === 'string' && err.message.trim().length > 0) {
      const fromJson = tryParseJsonError(err.message)
      if (fromJson) return fromJson
      return {
        code: typeof err.code === 'string' && err.code.trim() ? err.code : 'desktop.unknown_error',
        message_zh: err.message.trim(),
        message_en: err.message.trim(),
      }
    }
  }

  return {
    code: 'desktop.unknown_error',
    message_zh: '发生未知错误',
    message_en: 'Unknown error',
  }
}

export function formatHostError(err: unknown, locale: HostErrorLocale = 'zh-CN'): string {
  const parsed = parseHostError(err)
  const primary =
    locale === 'en-US'
      ? parsed.message_en || parsed.message_zh
      : parsed.message_zh || parsed.message_en
  if (parsed.details && parsed.details.trim().length > 0 && !primary.includes(parsed.details)) {
    return `${primary} (${parsed.details})`
  }
  return primary
}

export function isHostErrorCode(err: unknown, code: string): boolean {
  return parseHostError(err).code === code
}

function extractPortFromText(text: string | null | undefined): number | null {
  if (!text) return null
  const patterns = [
    /(?:local\s+)?port\s+(\d{1,5})/i,
    /端口\s*(\d{1,5})/,
    /(?:127\.0\.0\.1|localhost|0\.0\.0\.0):(\d{1,5})/,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match?.[1]) {
      const port = Number(match[1])
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return port
      }
    }
  }
  return null
}

export function isPortInUseError(err: unknown): PortInUseMatch | null {
  const parsed = parseHostError(err)
  if (parsed.code !== 'desktop.port_in_use') {
    return null
  }
  const port =
    extractPortFromText(parsed.message_en) ??
    extractPortFromText(parsed.message_zh) ??
    extractPortFromText(parsed.details)
  return { port }
}

export function isSecretLeakError(err: unknown): boolean {
  const code = parseHostError(err).code
  return (
    SECRET_LEAK_ERROR_CODES.has(code) ||
    code.includes('secret_leak') ||
    code.includes('secret_plaintext')
  )
}

const CONNECTION_REFUSED_RE =
  /connection refused|os error (?:61|111|10061)|econnrefused|actively refused|积极拒绝/i

const LOCAL_HOST_PORT_RE = /(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):(\d{1,5})/i

function parseLocalPortFromText(text: string | null | undefined): number | null {
  if (!text) return null
  const match = LOCAL_HOST_PORT_RE.exec(text)
  if (!match?.[1]) return null
  const port = Number(match[1])
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

function parseLocalPortFromUrl(rawUrl: string | null | undefined): number | null {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return null
  let parsed: URL | null = null
  try {
    parsed = new URL(trimmed)
  } catch {
    try {
      parsed = new URL(`http://${trimmed}`)
    } catch {
      return null
    }
  }
  const host = parsed.hostname.toLowerCase()
  const isLocal =
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host === '[::1]' ||
    host === '::1' ||
    host === '0.0.0.0'
  if (!isLocal) return null
  const portNum = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:' || parsed.protocol === 'wss:'
      ? 443
      : 80
  return Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null
}

export function detectLocalMockNotRunningError(
  err: unknown,
  ctx: LocalMockNotRunningContext,
): LocalMockNotRunningMatch | null {
  if (!err) return null
  const parsed = parseHostError(err)

  if (parsed.code === 'desktop.mock_not_running') {
    const port =
      extractPortFromText(parsed.message_en) ??
      extractPortFromText(parsed.message_zh) ??
      ctx.expectedMockPort ??
      9000
    return { port }
  }

  if (
    !ctx.hasActiveWorkspace ||
    ctx.mockRunning ||
    !ctx.expectedMockPort ||
    ctx.expectedMockPort <= 0
  ) {
    return null
  }

  const isRefused =
    CONNECTION_REFUSED_RE.test(parsed.message_en) ||
    CONNECTION_REFUSED_RE.test(parsed.message_zh) ||
    Boolean(parsed.details && CONNECTION_REFUSED_RE.test(parsed.details))
  if (!isRefused) {
    return null
  }

  const targetPort =
    parseLocalPortFromText(parsed.message_en) ??
    parseLocalPortFromText(parsed.message_zh) ??
    parseLocalPortFromText(parsed.details) ??
    parseLocalPortFromUrl(ctx.requestUrl)

  if (targetPort === ctx.expectedMockPort) {
    return { port: ctx.expectedMockPort }
  }
  return null
}

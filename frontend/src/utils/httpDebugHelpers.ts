import type {
  MultipartFieldKind,
  MultipartFieldSpec,
  RequestAuthSpec,
  RequestBodyMode,
  RequestSettingsSpec,
} from '../types/host.ts'
import { applyQueryParamsToUrl, createKvRow, type KvRow } from './apiDraft.ts'

export interface BodyModeOption {
  mode: RequestBodyMode
  labelKey: string
  monacoLanguage: string | null
  defaultContentType: string | null
}

export type HttpBodyCategory = 'none' | 'multipart' | 'urlencoded' | 'raw' | 'binary'
export type HttpRawBodyFormat = 'json' | 'text' | 'xml' | 'html'

export const HTTP_BODY_CATEGORY_OPTIONS: ReadonlyArray<{
  category: HttpBodyCategory
  labelKey: string
}> = [
  { category: 'none', labelKey: 'api.bodyNone' },
  { category: 'multipart', labelKey: 'api.bodyMultipart' },
  { category: 'urlencoded', labelKey: 'api.bodyUrlencoded' },
  { category: 'raw', labelKey: 'api.bodyRaw' },
  { category: 'binary', labelKey: 'api.bodyBinary' },
]

export const HTTP_RAW_FORMAT_OPTIONS: ReadonlyArray<{
  mode: HttpRawBodyFormat
  labelKey: string
}> = [
  { mode: 'json', labelKey: 'api.bodyJson' },
  { mode: 'text', labelKey: 'api.bodyText' },
  { mode: 'xml', labelKey: 'api.bodyXml' },
  { mode: 'html', labelKey: 'api.bodyHtml' },
]

export function bodyModeToCategory(mode: RequestBodyMode): HttpBodyCategory {
  if (mode === 'none' || mode === 'multipart' || mode === 'urlencoded' || mode === 'binary') {
    return mode
  }
  return 'raw'
}

export function bodyModeToRawFormat(mode: RequestBodyMode): HttpRawBodyFormat {
  if (mode === 'json' || mode === 'text' || mode === 'xml' || mode === 'html') {
    return mode
  }
  return 'text'
}

export const HTTP_BODY_MODE_OPTIONS: BodyModeOption[] = [
  { mode: 'none', labelKey: 'api.bodyNone', monacoLanguage: null, defaultContentType: null },
  { mode: 'json', labelKey: 'api.bodyJson', monacoLanguage: 'json', defaultContentType: 'application/json' },
  { mode: 'text', labelKey: 'api.bodyText', monacoLanguage: 'plaintext', defaultContentType: 'text/plain; charset=utf-8' },
  { mode: 'xml', labelKey: 'api.bodyXml', monacoLanguage: 'xml', defaultContentType: 'application/xml' },
  { mode: 'html', labelKey: 'api.bodyHtml', monacoLanguage: 'html', defaultContentType: 'text/html; charset=utf-8' },
  { mode: 'javascript', labelKey: 'api.bodyJavascript', monacoLanguage: 'javascript', defaultContentType: 'application/javascript' },
  { mode: 'raw', labelKey: 'api.bodyRaw', monacoLanguage: 'plaintext', defaultContentType: 'text/plain' },
  { mode: 'multipart', labelKey: 'api.bodyMultipart', monacoLanguage: null, defaultContentType: 'multipart/form-data; boundary=<auto>' },
  { mode: 'urlencoded', labelKey: 'api.bodyUrlencoded', monacoLanguage: null, defaultContentType: 'application/x-www-form-urlencoded' },
  { mode: 'binary', labelKey: 'api.bodyBinary', monacoLanguage: null, defaultContentType: 'application/octet-stream' },
]

export const COMMON_HEADER_NAMES: string[] = [
  'Accept',
  'Accept-Encoding',
  'Accept-Language',
  'Authorization',
  'Cache-Control',
  'Connection',
  'Content-Type',
  'Cookie',
  'grpc-timeout',
  'Idempotency-Key',
  'If-Match',
  'If-Modified-Since',
  'If-None-Match',
  'Last-Event-ID',
  'Last-Modified',
  'Origin',
  'Pragma',
  'Range',
  'Referer',
  'Sec-WebSocket-Protocol',
  'traceparent',
  'tracestate',
  'User-Agent',
  'X-Api-Key',
  'X-Correlation-Id',
  'X-Forwarded-For',
  'X-Forwarded-Proto',
  'X-Mock-Token',
  'X-Real-IP',
  'X-Requested-With',
  'X-Request-Id',
  'X-SimMock-Project',
  'X-Tenant-Id',
  'X-Trace-Id',
]

export const COMMON_RESPONSE_HEADER_NAMES: string[] = [
  'Accept-Ranges',
  'Access-Control-Allow-Credentials',
  'Access-Control-Allow-Headers',
  'Access-Control-Allow-Methods',
  'Access-Control-Allow-Origin',
  'Access-Control-Expose-Headers',
  'Access-Control-Max-Age',
  'Cache-Control',
  'Content-Disposition',
  'Content-Encoding',
  'Content-Length',
  'Content-Range',
  'Content-Type',
  'ETag',
  'Expires',
  'Last-Modified',
  'Location',
  'Retry-After',
  'Sec-WebSocket-Protocol',
  'Set-Cookie',
  'Vary',
  'WWW-Authenticate',
  'X-Accel-Buffering',
  'X-Content-Type-Options',
  'X-RateLimit-Limit',
  'X-RateLimit-Remaining',
  'X-RateLimit-Reset',
  'X-Request-Id',
  'X-Trace-Id',
]

export const COMMON_CONTENT_TYPES: string[] = [
  'application/json',
  'application/json; charset=utf-8',
  'application/graphql+json',
  'application/grpc',
  'application/problem+json',
  'application/x-ndjson',
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'text/event-stream',
  'text/plain',
  'text/plain; charset=utf-8',
  'text/html; charset=utf-8',
  'application/xml',
  'application/javascript',
  'application/octet-stream',
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/svg+xml',
  '*/*',
]

export const HEADER_VALUE_PRESETS: Record<string, string[]> = {
  'content-type': COMMON_CONTENT_TYPES,
  accept: COMMON_CONTENT_TYPES,
  'cache-control': [
    'no-cache',
    'no-store',
    'max-age=0',
    'must-revalidate',
    'public, max-age=3600',
    'private, no-cache',
  ],
  connection: ['keep-alive', 'close', 'Upgrade'],
  'accept-encoding': ['gzip, deflate, br', 'gzip, deflate', 'br', 'gzip', 'identity'],
  'accept-language': [
    'zh-CN,zh;q=0.9,en;q=0.8',
    'en-US,en;q=0.9',
    'ja-JP,ja;q=0.9,en;q=0.8',
  ],
  authorization: ['Bearer ${vars.API_TOKEN}', 'Basic ${vars.BASIC_AUTH}'],
  'x-requested-with': ['XMLHttpRequest'],
  pragma: ['no-cache'],
}

export function getHeaderValueSuggestions(headerKey: string): string[] {
  const normalized = (headerKey || '').trim().toLowerCase()
  if (!normalized) return []
  return HEADER_VALUE_PRESETS[normalized] ?? []
}

export const DEFAULT_REQUEST_AUTH: RequestAuthSpec = {
  kind: 'none',
  token: '',
  username: '',
  password: '',
  api_key_name: 'X-API-Key',
  api_key_value: '',
  api_key_in: 'header',
}

export const DEFAULT_REQUEST_SETTINGS: RequestSettingsSpec = {
  timeout_ms: 30000,
  follow_redirects: true,
  max_redirects: 5,
  max_response_bytes: 16 * 1024 * 1024,
  insecure_tls: false,
  auto_decompress: true,
}

export function createDefaultAuthSpec(): RequestAuthSpec {
  return { ...DEFAULT_REQUEST_AUTH }
}

export function createDefaultSettingsSpec(): RequestSettingsSpec {
  return { ...DEFAULT_REQUEST_SETTINGS }
}

const VALID_BODY_MODES = new Set<RequestBodyMode>(HTTP_BODY_MODE_OPTIONS.map((o) => o.mode))

export function normalizeBodyMode(raw?: string | null): RequestBodyMode {
  if (!raw) return 'none'
  const lower = raw.trim().toLowerCase()
  if (lower === 'form') return 'urlencoded'
  if (VALID_BODY_MODES.has(lower as RequestBodyMode)) {
    return lower as RequestBodyMode
  }
  return 'none'
}

export function bodyModeMonacoLanguage(mode: RequestBodyMode): string {
  const opt = HTTP_BODY_MODE_OPTIONS.find((o) => o.mode === mode)
  return opt?.monacoLanguage ?? 'plaintext'
}

export function inferMimeFromFilePath(filePath: string): string {
  const cleaned = filePath.trim()
  const dot = cleaned.lastIndexOf('.')
  if (dot < 0 || dot === cleaned.length - 1) return 'application/octet-stream'
  const ext = cleaned.slice(dot + 1).toLowerCase()
  switch (ext) {
    case 'json':
      return 'application/json'
    case 'txt':
    case 'log':
    case 'md':
      return 'text/plain; charset=utf-8'
    case 'html':
    case 'htm':
      return 'text/html; charset=utf-8'
    case 'xml':
      return 'application/xml'
    case 'csv':
      return 'text/csv; charset=utf-8'
    case 'js':
    case 'mjs':
      return 'application/javascript'
    case 'css':
      return 'text/css'
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'svg':
      return 'image/svg+xml'
    case 'pdf':
      return 'application/pdf'
    case 'zip':
      return 'application/zip'
    case 'gz':
      return 'application/gzip'
    default:
      return 'application/octet-stream'
  }
}

export function inferMimeFromTextValue(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    const parseCandidate = (candidate: string): boolean => {
      try {
        const parsed: unknown = JSON.parse(candidate)
        return typeof parsed === 'object' && parsed !== null
      } catch {
        return false
      }
    }
    if (
      parseCandidate(trimmed) ||
      (trimmed.includes('${') && parseCandidate(trimmed.replace(/\$\{[^}]+\}/g, '0')))
    ) {
      return 'application/json'
    }
  }
  if (/^<!doctype\s+html\b/i.test(trimmed) || /^<html(?:\s[^>]*)?>/i.test(trimmed)) {
    return 'text/html; charset=utf-8'
  }
  if (
    /^<\?xml\b/i.test(trimmed) ||
    /^<[A-Za-z_][\w:.-]*(?:\s+[^<>]*)?\/>$/.test(trimmed)
  ) {
    return 'application/xml'
  }
  const openTag = trimmed.match(/^<([A-Za-z_][\w:.-]*)(?:\s[^<>]*)?>/)
  const closeTag = trimmed.match(/<\/([A-Za-z_][\w:.-]*)\s*>$/)
  if (openTag && closeTag && openTag[1] === closeTag[1]) {
    return 'application/xml'
  }
  return 'text/plain'
}

export function inferMultipartFieldMime(
  fieldType: MultipartFieldKind,
  value: string,
  filePath: string,
): string {
  if (fieldType === 'file') {
    return filePath.trim() ? inferMimeFromFilePath(filePath) : ''
  }
  return inferMimeFromTextValue(value)
}

export function resolveAutoBackfillContentType(params: {
  currentContentType: string
  lastAutoContentType?: string
  prevInferred: string
  nextInferred: string
}): { contentType: string; autoManaged: boolean } {
  const current = params.currentContentType.trim()
  const isAutoManaged =
    !current ||
    (params.lastAutoContentType !== undefined && current === params.lastAutoContentType) ||
    (Boolean(params.prevInferred) && current === params.prevInferred)
  if (isAutoManaged) {
    return {
      contentType: params.nextInferred,
      autoManaged: params.nextInferred.length > 0,
    }
  }
  return {
    contentType: params.currentContentType,
    autoManaged: false,
  }
}

export function defaultContentTypeForBodyMode(
  mode: RequestBodyMode,
  binaryFilePath?: string,
): string | null {
  if (mode === 'binary') {
    return binaryFilePath?.trim()
      ? inferMimeFromFilePath(binaryFilePath)
      : 'application/octet-stream'
  }
  const opt = HTTP_BODY_MODE_OPTIONS.find((o) => o.mode === mode)
  return opt?.defaultContentType ?? null
}

export function isBodyNonEmpty(state: {
  bodyMode: RequestBodyMode
  bodyText: string
  multipartFields: MultipartFieldSpec[]
  binaryFilePath: string
}): boolean {
  if (state.bodyMode === 'none') return false
  if (state.bodyMode === 'multipart') {
    return state.multipartFields.some(
      (f) => f.enabled && (f.key.trim().length > 0 || f.value.length > 0 || f.file_path.trim().length > 0),
    )
  }
  if (state.bodyMode === 'binary') {
    return state.binaryFilePath.trim().length > 0
  }
  return state.bodyText.trim().length > 0
}

export interface AutoHeaderRow {
  key: string
  value: string
  isCalculated: boolean
  calculatedKind?: 'generated' | 'calculated' | 'auth'
  enabled: boolean
  toggleable: boolean
  overriddenByCustom: boolean
}

export function computeAutoGeneratedHeaders(params: {
  url: string
  bodyMode: RequestBodyMode
  hasBody: boolean
  binaryFilePath?: string
  auth: RequestAuthSpec
  customHeaders: KvRow[]
  disabledAutoHeaders: string[]
  autoDecompress: boolean
}): AutoHeaderRow[] {
  const disabledSet = new Set(params.disabledAutoHeaders.map((k) => k.trim().toLowerCase()))
  const customEnabledSet = new Set(
    params.customHeaders
      .filter((r) => r.enabled && r.key.trim().length > 0)
      .map((r) => r.key.trim().toLowerCase()),
  )

  const makeRow = (
    key: string,
    value: string,
    opts: {
      isCalculated?: boolean
      calculatedKind?: 'generated' | 'calculated' | 'auth'
      toggleable?: boolean
    } = {},
  ): AutoHeaderRow => {
    const lower = key.toLowerCase()
    const toggleable = opts.toggleable ?? true
    return {
      key,
      value,
      isCalculated: opts.isCalculated ?? false,
      calculatedKind: opts.calculatedKind,
      enabled: toggleable ? !disabledSet.has(lower) : true,
      toggleable,
      overriddenByCustom: customEnabledSet.has(lower),
    }
  }

  const rows: AutoHeaderRow[] = [
    makeRow('SimMock-Request-Id', '', { isCalculated: true, calculatedKind: 'generated' }),
    makeRow('Host', '', { isCalculated: true, calculatedKind: 'calculated', toggleable: false }),
    makeRow('User-Agent', 'SimMock/1.0.0'),
    makeRow('Connection', 'keep-alive'),
    makeRow('Accept', '*/*'),
  ]

  if (params.autoDecompress) {
    rows.push(makeRow('Accept-Encoding', 'gzip, deflate, br'))
  }

  rows.push(makeRow('Cache-Control', 'no-cache'))

  if (params.hasBody) {
    rows.push(
      makeRow('Content-Length', '', {
        isCalculated: true,
        calculatedKind: 'calculated',
        toggleable: false,
      }),
    )
  }

  if (params.bodyMode !== 'none') {
    const ct = defaultContentTypeForBodyMode(params.bodyMode, params.binaryFilePath)
    if (ct) {
      rows.push(makeRow('Content-Type', ct))
    }
  }

  if (params.auth.kind === 'bearer' && params.auth.token.trim().length > 0) {
    rows.push(
      makeRow('Authorization', 'Bearer ••••••', {
        isCalculated: true,
        calculatedKind: 'auth',
        toggleable: false,
      }),
    )
  } else if (
    params.auth.kind === 'basic' &&
    (params.auth.username.length > 0 || params.auth.password.length > 0)
  ) {
    rows.push(
      makeRow('Authorization', 'Basic ••••••', {
        isCalculated: true,
        calculatedKind: 'auth',
        toggleable: false,
      }),
    )
  } else if (
    params.auth.kind === 'api_key' &&
    params.auth.api_key_in === 'header' &&
    params.auth.api_key_name.trim().length > 0 &&
    params.auth.api_key_value.length > 0
  ) {
    rows.push(
      makeRow(params.auth.api_key_name.trim(), '••••••', {
        isCalculated: true,
        calculatedKind: 'auth',
        toggleable: false,
      }),
    )
  }

  return rows
}

export function extractPathParamNames(url: string): string[] {
  if (!url) return []
  const hashIdx = url.indexOf('#')
  const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url
  const queryIdx = beforeHash.indexOf('?')
  const beforeQuery = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash

  let pathStart = 0
  const schemeIdx = beforeQuery.indexOf('://')
  if (schemeIdx >= 0) {
    const slashAfterHost = beforeQuery.indexOf('/', schemeIdx + 3)
    if (slashAfterHost < 0) return []
    pathStart = slashAfterHost
  } else if (beforeQuery.startsWith('${')) {
    const closeBrace = beforeQuery.indexOf('}')
    if (closeBrace < 0) return []
    const slashAfterTpl = beforeQuery.indexOf('/', closeBrace + 1)
    if (slashAfterTpl < 0) return []
    pathStart = slashAfterTpl
  } else if (!beforeQuery.startsWith('/')) {
    return []
  }

  const pathPart = beforeQuery.slice(pathStart)
  const seen = new Set<string>()
  const names: string[] = []
  for (const seg of pathPart.split('/')) {
    let candidate = ''
    if (seg.startsWith(':') && seg.length > 1) {
      candidate = seg.slice(1)
    } else if (seg.startsWith('{') && seg.endsWith('}') && !seg.startsWith('${') && seg.length > 2) {
      candidate = seg.slice(1, -1)
    }
    if (candidate && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(candidate) && !seen.has(candidate)) {
      seen.add(candidate)
      names.push(candidate)
    }
  }
  return names
}

export function parseBulkKvText(raw: string): KvRow[] {
  if (!raw.trim()) return []
  const rows: KvRow[] = []
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line) continue
    let enabled = true
    if (line.startsWith('//')) {
      enabled = false
      line = line.slice(2).trim()
    } else if (line.startsWith('#')) {
      enabled = false
      line = line.slice(1).trim()
    }
    if (!line) continue

    const colonIdx = line.indexOf(':')
    const eqIdx = line.indexOf('=')
    let sepIdx = -1
    if (colonIdx >= 0 && eqIdx >= 0) {
      sepIdx = Math.min(colonIdx, eqIdx)
    } else if (colonIdx >= 0) {
      sepIdx = colonIdx
    } else if (eqIdx >= 0) {
      sepIdx = eqIdx
    }
    let key = ''
    let value = ''
    if (sepIdx >= 0) {
      key = line.slice(0, sepIdx).trim()
      value = line.slice(sepIdx + 1).trim()
    } else {
      key = line
    }
    if (key.length > 0 || value.length > 0) {
      rows.push(createKvRow(key, value, enabled))
    }
  }
  return rows
}

export function serializeBulkKvText(rows: KvRow[]): string {
  return rows
    .filter((r) => r.key.trim().length > 0 || r.value.length > 0)
    .map((r) => `${r.enabled ? '' : '// '}${r.key}: ${r.value}`)
    .join('\n')
}

export function formatXmlSimple(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return raw
  const normalized = trimmed.replace(/>\s+</g, '><')
  const tokens = normalized.split(/(<[^>]+>)/g).filter((t) => t.length > 0)
  let indent = 0
  const lines: string[] = []
  for (const token of tokens) {
    if (token.startsWith('</')) {
      indent = Math.max(0, indent - 1)
      lines.push(`${'  '.repeat(indent)}${token}`)
    } else if (token.startsWith('<') && !token.startsWith('<?') && !token.startsWith('<!') && !token.endsWith('/>')) {
      lines.push(`${'  '.repeat(indent)}${token}`)
      indent += 1
    } else {
      const text = token.trim()
      if (text) {
        lines.push(`${'  '.repeat(indent)}${text}`)
      }
    }
  }
  return lines.join('\n')
}

export function detectSuspectedPlaintextSecret(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (trimmed.includes('${') || trimmed.includes('{{')) return false
  if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(trimmed)) return true
  if (/^(smp_|sk-|ghp_|gho_|glpat-|xoxb-|AKIA)/.test(trimmed)) return true
  if (trimmed.length >= 24 && /^[A-Za-z0-9._~+/=-]+$/.test(trimmed)) return true
  return false
}

export interface ParsedCookieRow {
  name: string
  value: string
  domain: string
  path: string
  expires: string
  httpOnly: boolean
  secure: boolean
  sameSite: string
}

export function parseSetCookieHeaders(setCookies: string[]): ParsedCookieRow[] {
  const rows: ParsedCookieRow[] = []
  for (const raw of setCookies) {
    if (!raw || !raw.trim()) continue
    const segments = raw.split(';').map((s) => s.trim())
    const first = segments.shift() ?? ''
    const eqIdx = first.indexOf('=')
    if (eqIdx <= 0) continue
    const row: ParsedCookieRow = {
      name: first.slice(0, eqIdx).trim(),
      value: first.slice(eqIdx + 1).trim(),
      domain: '',
      path: '',
      expires: '',
      httpOnly: false,
      secure: false,
      sameSite: '',
    }
    for (const attr of segments) {
      if (!attr) continue
      const idx = attr.indexOf('=')
      const k = (idx >= 0 ? attr.slice(0, idx) : attr).trim().toLowerCase()
      const v = idx >= 0 ? attr.slice(idx + 1).trim() : ''
      if (k === 'domain') row.domain = v
      else if (k === 'path') row.path = v
      else if (k === 'expires') row.expires = row.expires || v
      else if (k === 'max-age') row.expires = v ? `Max-Age=${v}s` : row.expires
      else if (k === 'httponly') row.httpOnly = true
      else if (k === 'secure') row.secure = true
      else if (k === 'samesite') row.sameSite = v
    }
    rows.push(row)
  }
  return rows
}

function shellEscapeSingle(raw: string): string {
  return `'${raw.replace(/'/g, "'\\''")}'`
}

function maskCurlSecret(raw: string): string {
  if (raw.includes('${secrets.') || detectSuspectedPlaintextSecret(raw)) {
    return '${SECRET_VALUE}'
  }
  return raw
}

export function buildDebugCurlCommand(params: {
  method: string
  url: string
  params: KvRow[]
  headers: KvRow[]
  disabledAutoHeaders: string[]
  bodyMode: RequestBodyMode
  bodyText: string
  multipartFields: MultipartFieldSpec[]
  binaryFilePath: string
  auth: RequestAuthSpec
  settings: RequestSettingsSpec
}): string {
  const effectiveUrl =
    params.params.length > 0 ? applyQueryParamsToUrl(params.url, params.params) : params.url
  const parts: string[] = ['curl']
  if (params.settings.insecure_tls) {
    parts.push('-k')
  }
  parts.push('-X', params.method.toUpperCase() || 'GET')

  const disabledSet = new Set(params.disabledAutoHeaders.map((k) => k.trim().toLowerCase()))
  const customKeys = new Set<string>()
  for (const row of params.headers) {
    if (!row.enabled || !row.key.trim()) continue
    const key = row.key.trim()
    customKeys.add(key.toLowerCase())
    const val = /authorization|cookie|api[-_]?key|token|secret/i.test(key)
      ? maskCurlSecret(row.value)
      : row.value
    parts.push('-H', shellEscapeSingle(`${key}: ${val}`))
  }

  if (params.auth.kind === 'bearer' && params.auth.token.trim() && !customKeys.has('authorization')) {
    parts.push('-H', shellEscapeSingle(`Authorization: Bearer ${maskCurlSecret(params.auth.token.trim())}`))
  } else if (
    params.auth.kind === 'basic' &&
    (params.auth.username || params.auth.password) &&
    !customKeys.has('authorization')
  ) {
    const safePass = maskCurlSecret(params.auth.password)
    parts.push('-u', shellEscapeSingle(`${params.auth.username}:${safePass}`))
  } else if (
    params.auth.kind === 'api_key' &&
    params.auth.api_key_in === 'header' &&
    params.auth.api_key_name.trim() &&
    params.auth.api_key_value
  ) {
    const keyName = params.auth.api_key_name.trim()
    if (!customKeys.has(keyName.toLowerCase())) {
      parts.push('-H', shellEscapeSingle(`${keyName}: ${maskCurlSecret(params.auth.api_key_value)}`))
    }
  }

  if (!disabledSet.has('user-agent') && !customKeys.has('user-agent')) {
    parts.push('-H', shellEscapeSingle('User-Agent: SimMock/1.0.0'))
  }

  if (params.bodyMode === 'multipart') {
    for (const f of params.multipartFields) {
      if (!f.enabled || !f.key.trim()) continue
      const mimeSuffix = f.content_type.trim() ? `;type=${f.content_type.trim()}` : ''
      if (f.field_type === 'file') {
        parts.push('-F', shellEscapeSingle(`${f.key.trim()}=@${f.file_path.trim()}${mimeSuffix}`))
      } else {
        parts.push('-F', shellEscapeSingle(`${f.key.trim()}=${f.value}${mimeSuffix}`))
      }
    }
  } else if (params.bodyMode === 'urlencoded') {
    for (const seg of params.bodyText.split('&').filter(Boolean)) {
      parts.push('--data-urlencode', shellEscapeSingle(seg))
    }
  } else if (params.bodyMode === 'binary' && params.binaryFilePath.trim()) {
    parts.push('--data-binary', shellEscapeSingle(`@${params.binaryFilePath.trim()}`))
  } else if (params.bodyMode !== 'none' && params.bodyText.trim()) {
    const ct = defaultContentTypeForBodyMode(params.bodyMode)
    if (ct && !disabledSet.has('content-type') && !customKeys.has('content-type')) {
      parts.push('-H', shellEscapeSingle(`Content-Type: ${ct}`))
    }
    parts.push('--data-raw', shellEscapeSingle(params.bodyText))
  }

  parts.push(shellEscapeSingle(effectiveUrl))
  return parts.join(' ')
}

import type {
  CaptureBreakpointRule,
  CaptureEntryDetail,
  CaptureEntrySummary,
  ProtocolKind,
} from '../types/host.ts'

export const SENSITIVE_CAPTURE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
])

export const CAPTURE_REDACTED_PLACEHOLDER = '<REDACTED>'

export interface CaptureClientFilter {
  keyword: string
  isRegex: boolean
  protocols: string[]
  resourceTypes: string[]
  methods: string[]
  statusGroups: string[]
  hostFocus: string | null
  onlyReplayed: boolean
  onlyIntercepted: boolean
}

export interface CaptureDomainNode {
  key: string
  scheme: string
  host: string
  port: number
  count: number
  errorCount: number
  interceptCount: number
  paths: Array<{ path: string; count: number; errorCount: number }>
}

export interface CaptureDiffLine {
  kind: 'same' | 'added' | 'removed'
  text: string
  leftLine: number | null
  rightLine: number | null
}

export interface VirtualWindow {
  startIndex: number
  endIndex: number
  offsetTop: number
  totalHeight: number
}

export interface CaptureDebugRequestDraft {
  protocol: ProtocolKind
  method: string
  url: string
  headers: Array<{ key: string; value: string; enabled: boolean; description: string }>
  body: string
  title: string
}

export function createDefaultCaptureFilter(): CaptureClientFilter {
  return {
    keyword: '',
    isRegex: false,
    protocols: [],
    resourceTypes: [],
    methods: [],
    statusGroups: [],
    hostFocus: null,
    onlyReplayed: false,
    onlyIntercepted: false,
  }
}

export function buildCaptureFullUrl(summary: CaptureEntrySummary): string {
  const isDefault =
    (summary.scheme === 'https' && summary.port === 443) ||
    (summary.scheme === 'http' && summary.port === 80) ||
    (summary.scheme === 'wss' && summary.port === 443) ||
    (summary.scheme === 'ws' && summary.port === 80)
  const hostFmt = summary.host.includes(':') ? `[${summary.host}]` : summary.host
  const authority = isDefault ? hostFmt : `${hostFmt}:${summary.port}`
  const pathPart = summary.path || '/'
  return summary.query_string
    ? `${summary.scheme}://${authority}${pathPart}?${summary.query_string}`
    : `${summary.scheme}://${authority}${pathPart}`
}

export function filterCaptureEntries(
  entries: CaptureEntrySummary[],
  filter: CaptureClientFilter,
): CaptureEntrySummary[] {
  const kw = filter.keyword.trim()
  let regex: RegExp | null = null
  if (kw && filter.isRegex) {
    try {
      regex = new RegExp(kw, 'i')
    } catch {
      return []
    }
  }
  const kwLower = kw.toLowerCase()
  const hostFocusLower = filter.hostFocus?.trim().toLowerCase() || ''
  const protoSet = new Set(filter.protocols.map((p) => p.toLowerCase()))
  const typeSet = new Set(filter.resourceTypes.map((t) => t.toLowerCase()))
  const methodSet = new Set(filter.methods.map((m) => m.toUpperCase()))
  const statusSet = new Set(filter.statusGroups.map((s) => s.toLowerCase()))

  const out: CaptureEntrySummary[] = []
  for (const item of entries) {
    if (hostFocusLower && item.host.toLowerCase() !== hostFocusLower) continue
    if (filter.onlyReplayed && !item.is_replay) continue
    if (filter.onlyIntercepted && !item.intercepted_phase) continue
    if (protoSet.size > 0 && !protoSet.has(item.scheme.toLowerCase())) continue
    if (typeSet.size > 0 && !typeSet.has(item.resource_type.toLowerCase())) continue
    if (methodSet.size > 0 && !methodSet.has(item.method.toUpperCase())) continue

    if (statusSet.size > 0) {
      let ok = false
      const code = item.status_code
      if (statusSet.has('2xx') && code !== null && code >= 200 && code <= 299) ok = true
      if (statusSet.has('3xx') && code !== null && code >= 300 && code <= 399) ok = true
      if (statusSet.has('4xx') && code !== null && code >= 400 && code <= 499) ok = true
      if (statusSet.has('5xx') && code !== null && code >= 500 && code <= 599) ok = true
      if (statusSet.has('err') && (code === null || item.error_code !== null)) ok = true
      if (!ok) continue
    }

    if (kw) {
      const fullUrl = buildCaptureFullUrl(item)
      if (regex) {
        if (!regex.test(fullUrl) && !regex.test(item.method)) continue
      } else if (
        !fullUrl.toLowerCase().includes(kwLower) &&
        !item.method.toLowerCase().includes(kwLower)
      ) {
        continue
      }
    }
    out.push(item)
  }
  return out
}

export function buildDomainTree(entries: CaptureEntrySummary[]): CaptureDomainNode[] {
  const byHost = new Map<
    string,
    {
      scheme: string
      host: string
      port: number
      count: number
      errorCount: number
      interceptCount: number
      paths: Map<string, { count: number; errorCount: number }>
    }
  >()

  for (const item of entries) {
    const key = `${item.scheme}://${item.host.toLowerCase()}:${item.port}`
    let node = byHost.get(key)
    if (!node) {
      node = {
        scheme: item.scheme,
        host: item.host,
        port: item.port,
        count: 0,
        errorCount: 0,
        interceptCount: 0,
        paths: new Map(),
      }
      byHost.set(key, node)
    }
    node.count += 1
    const isErr = item.error_code !== null || (item.status_code !== null && item.status_code >= 400)
    if (isErr) node.errorCount += 1
    if (item.intercepted_phase !== null) node.interceptCount += 1

    const pathKey = item.path || '/'
    const pStats = node.paths.get(pathKey) ?? { count: 0, errorCount: 0 }
    pStats.count += 1
    if (isErr) pStats.errorCount += 1
    node.paths.set(pathKey, pStats)
  }

  return Array.from(byHost.entries())
    .map(([key, node]) => ({
      key,
      scheme: node.scheme,
      host: node.host,
      port: node.port,
      count: node.count,
      errorCount: node.errorCount,
      interceptCount: node.interceptCount,
      paths: Array.from(node.paths.entries())
        .map(([path, s]) => ({ path, count: s.count, errorCount: s.errorCount }))
        .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path)),
    }))
    .sort((a, b) => b.count - a.count || a.host.localeCompare(b.host))
}

export function isSensitiveHeaderName(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    SENSITIVE_CAPTURE_HEADERS.has(lower) ||
    lower.includes('secret') ||
    lower.includes('token') ||
    lower.includes('password') ||
    lower.includes('api-key') ||
    lower.includes('apikey')
  )
}

export function redactCaptureHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    out[k] = isSensitiveHeaderName(k) ? CAPTURE_REDACTED_PLACEHOLDER : v
  }
  return out
}

function shellEscapePosix(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`
}

export function buildCaptureCurl(detail: CaptureEntryDetail, redactSensitive = true): string {
  const url = buildCaptureFullUrl(detail.summary)
  const headers = redactSensitive
    ? redactCaptureHeaders(detail.request_headers)
    : detail.request_headers
  const parts: string[] = [`curl -X ${detail.summary.method.toUpperCase()} ${shellEscapePosix(url)}`]

  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === 'host' || lower === 'content-length') continue
    parts.push(`  -H ${shellEscapePosix(`${key}: ${value}`)}`)
  }
  if (detail.request_body_preview && !detail.request_body_is_base64) {
    parts.push(`  --data-raw ${shellEscapePosix(detail.request_body_preview)}`)
  }
  return parts.join(' \\\n')
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function formatHexDump(raw: string, isBase64: boolean, maxBytes = 2048): string {
  if (!raw) return ''
  let bytes: Uint8Array
  if (isBase64) {
    try {
      const binary = atob(raw)
      const len = Math.min(binary.length, maxBytes)
      bytes = new Uint8Array(len)
      for (let i = 0; i < len; i += 1) {
        bytes[i] = binary.charCodeAt(i)
      }
    } catch {
      return raw.slice(0, maxBytes)
    }
  } else {
    const encoded = new TextEncoder().encode(raw)
    bytes = encoded.length > maxBytes ? encoded.subarray(0, maxBytes) : encoded
  }

  const lines: string[] = []
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const slice = bytes.subarray(offset, Math.min(offset + 16, bytes.length))
    const addr = offset.toString(16).padStart(8, '0')
    const hexParts: string[] = []
    let ascii = ''
    for (let i = 0; i < 16; i += 1) {
      if (i < slice.length) {
        const b = slice[i]
        hexParts.push(b.toString(16).padStart(2, '0'))
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.'
      } else {
        hexParts.push('  ')
      }
    }
    const hexGrouped = `${hexParts.slice(0, 8).join(' ')}  ${hexParts.slice(8).join(' ')}`
    lines.push(`${addr}  ${hexGrouped}  |${ascii}|`)
  }
  return lines.join('\n')
}

export function computeCaptureBodyDiff(before: string, after: string): CaptureDiffLine[] {
  const aLines = before.split(/\r?\n/)
  const bLines = after.split(/\r?\n/)
  const maxLen = Math.min(Math.max(aLines.length, bLines.length), 1500)
  const out: CaptureDiffLine[] = []
  let left = 0
  let right = 0

  while ((left < aLines.length || right < bLines.length) && out.length < maxLen * 2) {
    const l = aLines[left]
    const r = bLines[right]
    if (l === r) {
      out.push({ kind: 'same', text: l ?? '', leftLine: left + 1, rightLine: right + 1 })
      left += 1
      right += 1
      continue
    }
    if (left < aLines.length && (right >= bLines.length || aLines[left + 1] === r)) {
      out.push({ kind: 'removed', text: l ?? '', leftLine: left + 1, rightLine: null })
      left += 1
      continue
    }
    if (right < bLines.length && (left >= aLines.length || l === bLines[right + 1])) {
      out.push({ kind: 'added', text: r ?? '', leftLine: null, rightLine: right + 1 })
      right += 1
      continue
    }
    if (left < aLines.length) {
      out.push({ kind: 'removed', text: l ?? '', leftLine: left + 1, rightLine: null })
      left += 1
    }
    if (right < bLines.length) {
      out.push({ kind: 'added', text: r ?? '', leftLine: null, rightLine: right + 1 })
      right += 1
    }
  }
  return out
}

export function computeVirtualWindow(
  total: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = 28,
  overscan = 8,
): VirtualWindow {
  if (total <= 0 || rowHeight <= 0) {
    return { startIndex: 0, endIndex: 0, offsetTop: 0, totalHeight: 0 }
  }
  const safeScroll = Math.max(0, scrollTop)
  const safeHeight = Math.max(rowHeight, viewportHeight)
  const visibleStart = Math.floor(safeScroll / rowHeight)
  const visibleCount = Math.ceil(safeHeight / rowHeight)
  const startIndex = Math.max(0, visibleStart - overscan)
  const endIndex = Math.min(total, visibleStart + visibleCount + overscan)
  return {
    startIndex,
    endIndex,
    offsetTop: startIndex * rowHeight,
    totalHeight: total * rowHeight,
  }
}

export function suggestedPinningDomains(): string[] {
  return [
    '*.apple.com',
    '*.icloud.com',
    '*.mzstatic.com',
    '*.windowsupdate.com',
    '*.digicert.com',
    '*.ocsp.apple.com',
    '*.gvt1.com',
    '*.accounts.google.com',
    '*.bankofchina.com',
    '*.icbc.com.cn',
    '*.cmbchina.com',
    '*.alipay.com',
  ]
}

export function buildDebugRequestFromCaptureDetail(
  detail: CaptureEntryDetail,
): CaptureDebugRequestDraft {
  const s = detail.summary
  let protocol: ProtocolKind = 'http'
  if (s.scheme === 'ws' || s.scheme === 'wss' || s.resource_type === 'ws') {
    protocol = 'websocket'
  } else if (s.resource_type === 'sse') {
    protocol = 'sse'
  }
  const headers = Object.entries(detail.request_headers)
    .filter(([k]) => !['host', 'content-length'].includes(k.toLowerCase()))
    .map(([key, value]) => ({
      key,
      value,
      enabled: true,
      description: '',
    }))
  return {
    protocol,
    method: s.method.toUpperCase(),
    url: buildCaptureFullUrl(s),
    headers,
    body: detail.request_body_is_base64 ? '' : detail.request_body_preview,
    title: `${s.method.toUpperCase()} ${s.path || '/'}`,
  }
}

export interface CaptureKvRow {
  id: string
  key: string
  value: string
  enabled: boolean
}

let kvSeq = 0
export function nextCaptureKvId(prefix = 'kv'): string {
  kvSeq += 1
  return `${prefix}-${kvSeq}`
}

export function parseUrlQueryRows(rawUrl: string): CaptureKvRow[] {
  const trimmed = rawUrl.trim()
  if (!trimmed) return []
  try {
    const parsed = new URL(trimmed)
    const rows: CaptureKvRow[] = []
    parsed.searchParams.forEach((value, key) => {
      rows.push({ id: nextCaptureKvId('q'), key, value, enabled: true })
    })
    return rows
  } catch {
    const qIdx = trimmed.indexOf('?')
    if (qIdx < 0) return []
    const afterQ = trimmed.slice(qIdx + 1)
    const hashIdx = afterQ.indexOf('#')
    const queryStr = hashIdx >= 0 ? afterQ.slice(0, hashIdx) : afterQ
    const params = new URLSearchParams(queryStr)
    const rows: CaptureKvRow[] = []
    params.forEach((value, key) => {
      rows.push({ id: nextCaptureKvId('q'), key, value, enabled: true })
    })
    return rows
  }
}

export function applyQueryRowsToUrl(rawUrl: string, rows: CaptureKvRow[]): string {
  const trimmed = rawUrl.trim()
  const params = new URLSearchParams()
  for (const row of rows) {
    if (!row.enabled) continue
    if (!row.key.trim() && !row.value) continue
    params.append(row.key, row.value)
  }
  const qs = params.toString()
  if (!trimmed) return qs ? `?${qs}` : ''
  try {
    const parsed = new URL(trimmed)
    parsed.search = qs ? `?${qs}` : ''
    return parsed.toString()
  } catch {
    const hashIdx = trimmed.indexOf('#')
    const hash = hashIdx >= 0 ? trimmed.slice(hashIdx) : ''
    const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed
    const qIdx = beforeHash.indexOf('?')
    const base = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash
    return qs ? `${base}?${qs}${hash}` : `${base}${hash}`
  }
}

export function isFormUrlEncodedContentType(headers: Record<string, string>): boolean {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-type') {
      return v.toLowerCase().includes('application/x-www-form-urlencoded')
    }
  }
  return false
}

export function parseFormUrlEncodedRows(body: string): CaptureKvRow[] {
  if (!body.trim()) return []
  const params = new URLSearchParams(body)
  const rows: CaptureKvRow[] = []
  params.forEach((value, key) => {
    rows.push({ id: nextCaptureKvId('f'), key, value, enabled: true })
  })
  return rows
}

export function serializeFormUrlEncodedRows(rows: CaptureKvRow[]): string {
  const params = new URLSearchParams()
  for (const row of rows) {
    if (!row.enabled) continue
    if (!row.key.trim() && !row.value) continue
    params.append(row.key, row.value)
  }
  return params.toString()
}

export function headersRecordToRows(headers: Record<string, string>): CaptureKvRow[] {
  return Object.entries(headers).map(([key, value]) => ({
    id: nextCaptureKvId('h'),
    key,
    value,
    enabled: true,
  }))
}

export function rowsToHeadersRecord(rows: CaptureKvRow[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of rows) {
    if (!row.enabled) continue
    const k = row.key.trim()
    if (!k) continue
    out[k] = row.value
  }
  return out
}

export function buildEndpointBreakpointPattern(
  entry: Pick<CaptureEntrySummary, 'scheme' | 'host' | 'port' | 'path'>,
): string {
  const isDefault =
    (entry.scheme === 'https' && entry.port === 443) ||
    (entry.scheme === 'http' && entry.port === 80) ||
    (entry.scheme === 'wss' && entry.port === 443) ||
    (entry.scheme === 'ws' && entry.port === 80)
  const hostFmt = entry.host.includes(':') ? `[${entry.host}]` : entry.host
  const authority = isDefault ? hostFmt : `${hostFmt}:${entry.port}`
  const pathPart = entry.path || '/'
  return `${entry.scheme}://${authority}${pathPart}*`
}

export function findEndpointBreakpointRule(
  rules: CaptureBreakpointRule[],
  entry: Pick<CaptureEntrySummary, 'scheme' | 'host' | 'port' | 'path' | 'method'>,
): CaptureBreakpointRule | null {
  const pattern = buildEndpointBreakpointPattern(entry).toLowerCase()
  const method = entry.method.trim().toUpperCase()
  return (
    rules.find((rule) => {
      if (rule.is_regex) return false
      if (rule.url_pattern.trim().toLowerCase() !== pattern) return false
      if (rule.methods.length === 0) return true
      return rule.methods.some((m) => m.trim().toUpperCase() === method)
    }) ?? null
  )
}

export function parsePendingUrlParts(rawUrl: string): {
  scheme: string
  host: string
  pathWithQuery: string
} {
  try {
    const parsed = new URL(rawUrl)
    return {
      scheme: parsed.protocol.replace(/:$/, ''),
      host: parsed.host,
      pathWithQuery: `${parsed.pathname || '/'}${parsed.search || ''}`,
    }
  } catch {
    return {
      scheme: 'http',
      host: '',
      pathWithQuery: rawUrl,
    }
  }
}

export type BodyFormat = 'none' | 'urlencoded' | 'raw' | 'form_data'
export type RawType = 'json' | 'text' | 'xml'

export interface BodyFormRow {
  key: string
  value: string
  enabled: boolean
  type?: 'text' | 'file'
  assetId?: number | null
  assetName?: string | null
}

export interface BodyFormRowWire {
  key: string
  value: string
  enabled: boolean
  type?: 'text' | 'file'
  asset_id?: number | null
}

export function wireToRow(r: BodyFormRowWire): BodyFormRow {
  return {
    key: r.key ?? '',
    value: r.value ?? '',
    enabled: r.enabled !== false,
    type: r.type === 'file' ? 'file' : 'text',
    assetId: r.asset_id ?? null,
    assetName: null,
  }
}

export function rowToWire(r: BodyFormRow): BodyFormRowWire {
  return {
    key: r.key,
    value: r.value,
    enabled: r.enabled,
    type: r.type === 'file' ? 'file' : 'text',
    asset_id: r.assetId ?? null,
  }
}

export function countHeaderKeys(headersText: string): number | null {
  const src = (headersText || '').trim()
  if (!src) return 0
  try {
    const obj = JSON.parse(src)
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    return Object.keys(obj).length
  } catch {
    return null
  }
}

export function headerEntryEnabled(v: unknown): boolean {
  return !(v !== null && typeof v === 'object' && (v as Record<string, unknown>).enabled === false)
}

export function countEnabledHeaders(headers: Record<string, unknown> | null | undefined): number {
  return Object.entries(headers || {}).filter(([, v]) => headerEntryEnabled(v)).length
}

export type ParamRow = BodyFormRow

export const BODY_FORMATS: { value: BodyFormat; label: string }[] = [
  { value: 'none', label: 'none' },
  { value: 'form_data', label: 'form-data' },
  { value: 'urlencoded', label: 'x-www-form-urlencoded' },
  { value: 'raw', label: 'raw' },
]

export const RAW_TYPES: { value: RawType; label: string }[] = [
  { value: 'json', label: 'JSON' },
  { value: 'text', label: 'Text' },
  { value: 'xml', label: 'XML' },
]

export const CONTENT_TYPE_BY_RAW: Record<RawType, string> = {
  json: 'application/json',
  text: 'text/plain',
  xml: 'application/xml',
}

export function contentTypeOfFormat(
  format: BodyFormat | null | undefined,
  rawType: RawType | null | undefined,
): string | null {
  switch (format) {
    case 'raw':
      return CONTENT_TYPE_BY_RAW[rawType ?? 'json']
    case 'urlencoded':
      return 'application/x-www-form-urlencoded'
    case 'form_data':
      return null
    default:
      return null
  }
}

export function splitUrl(url: string): { base: string; query: string; fragment: string } {
  const u = url ?? ''
  const hashAt = u.indexOf('#')
  const fragment = hashAt >= 0 ? u.slice(hashAt + 1) : ''
  const beforeHash = hashAt >= 0 ? u.slice(0, hashAt) : u
  const qAt = beforeHash.indexOf('?')
  if (qAt < 0) return { base: beforeHash, query: '', fragment }
  return { base: beforeHash.slice(0, qAt), query: beforeHash.slice(qAt + 1), fragment }
}

export function queryPairsFromUrl(url: string): { key: string; value: string }[] {
  const { query } = splitUrl(url)
  if (!query) return []
  const out: { key: string; value: string }[] = []
  for (const seg of query.split('&')) {
    if (!seg) continue
    const eq = seg.indexOf('=')
    const rawKey = eq >= 0 ? seg.slice(0, eq) : seg
    const rawVal = eq >= 0 ? seg.slice(eq + 1) : ''
    out.push({ key: safeDecode(rawKey), value: safeDecode(rawVal) })
  }
  return out
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '))
  } catch {
    return s
  }
}

function safeEncode(s: string): string {
  try {
    return encodeURIComponent(s)
  } catch {
    return s
  }
}

export function applyQueryRows(url: string, rows: ParamRow[]): string {
  const { base, fragment } = splitUrl(url)
  const qs = rows
    .filter((r) => r.enabled && r.key !== '')
    .map((r) => `${safeEncode(r.key)}=${safeEncode(r.value)}`)
    .join('&')
  return base + (qs ? `?${qs}` : '') + (fragment ? `#${fragment}` : '')
}

export function mergeQueryRows(prev: ParamRow[], next: { key: string; value: string }[]): ParamRow[] {
  const pool = prev.slice()
  const out: ParamRow[] = next.map((p) => {
    const idx = pool.findIndex((r) => r.key === p.key)
    if (idx < 0) return { key: p.key, value: p.value, enabled: true }
    const [match] = pool.splice(idx, 1)
    return { key: p.key, value: p.value, enabled: match.enabled }
  })
  for (const r of pool) {
    if (!r.enabled) out.push({ ...r })
  }
  return out
}

export function queryRowsFromCtx(ctx: {
  query?: Record<string, unknown> | null
  path?: string | null
}): BodyFormRow[] {
  const rows: BodyFormRow[] = []
  const seen = new Set<string>()
  for (const [k, v] of Object.entries(ctx.query || {})) {
    if (!k) continue
    seen.add(k)
    rows.push({ key: k, value: v == null ? '' : String(v), enabled: true })
  }
  for (const p of queryPairsFromUrl(ctx.path || '')) {
    if (!p.key || seen.has(p.key)) continue
    rows.push({ key: p.key, value: p.value, enabled: true })
  }
  return rows
}

export function queryDictFromRows(rows: BodyFormRow[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const r of rows) {
    if (!r.enabled || r.key === '') continue
    out[r.key] = r.value
  }
  return out
}

export function serializeUrlencoded(rows: BodyFormRow[]): string {
  return rows
    .filter((r) => r.enabled && r.key !== '')
    .map((r) => `${safeEncode(r.key)}=${safeEncode(r.value)}`)
    .join('&')
}

export interface CtSyncResult {
  text: string
  ok: boolean
}

export function setContentTypeHeader(headersText: string, ct: string | null): CtSyncResult {
  const src = headersText ?? ''
  if (!src.trim()) {
    if (!ct) return { text: '', ok: true }
    return { text: JSON.stringify({ 'Content-Type': ct }, null, 2), ok: true }
  }
  let obj: unknown
  try {
    obj = JSON.parse(src)
  } catch {
    return { text: src, ok: false }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { text: src, ok: false }
  const rec = obj as Record<string, unknown>
  for (const k of Object.keys(rec)) {
    if (k.toLowerCase() === 'content-type') delete rec[k]
  }
  if (ct) rec['Content-Type'] = ct
  return { text: JSON.stringify(rec, null, 2), ok: true }
}

export function readContentType(headersText: string): string | null {
  try {
    const obj = JSON.parse(headersText || '{}')
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (k.toLowerCase() === 'content-type' && typeof v === 'string') return v
    }
  } catch {
    // ignore invalid json
  }
  return null
}

export interface DerivedFormat {
  format: BodyFormat
  rawType: RawType
}

export function deriveBodyFormat(op: {
  http_body_format?: string | null
  http_raw_type?: string | null
  http_body?: string | null
  http_headers?: Record<string, string> | null
}): DerivedFormat {
  const fmt = (op.http_body_format ?? 'raw') as BodyFormat
  if (fmt !== 'raw') return { format: fmt, rawType: (op.http_raw_type ?? 'json') as RawType }
  const headers = op.http_headers ?? {}
  let ct = ''
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-type' && typeof v === 'string') {
      ct = v.toLowerCase()
      break
    }
  }
  let rawType: RawType = 'json'
  if (ct.includes('json')) rawType = 'json'
  else if (ct.includes('xml')) rawType = 'xml'
  else if (ct.startsWith('text/')) rawType = 'text'
  return { format: 'raw', rawType: (op.http_raw_type ?? rawType) as RawType }
}

export function formatHasBody(format: BodyFormat, rows: BodyFormRow[], rawText: string): boolean {
  switch (format) {
    case 'none':
      return false
    case 'raw':
      return !!rawText && rawText.trim() !== ''
    case 'urlencoded':
    case 'form_data':
      return rows.some((r) => r.enabled && (r.key !== '' || r.type === 'file'))
  }
}

import type { DebugHistoryRecord } from '../types/host.ts'

export type HistoryDayGroupKey = 'today' | 'yesterday' | 'earlier'

export interface ParsedHistorySnapshot {
  headers: Array<[string, string]>
  bodyPreview: string
  contentType: string
  requestId: string | null
}

const AUTO_HEADER_SKIP = new Set(['host', 'content-length', 'simmock-request-id'])

export function isMaskedSecretPlaceholder(val: string): boolean {
  const trimmed = val.trim()
  return (
    trimmed === '[REDACTED]' ||
    trimmed === '***' ||
    trimmed === '••••••' ||
    trimmed.includes('[REDACTED]')
  )
}

export function inferBodyModeFromContentType(ct: string): 'json' | 'xml' | 'html' | 'text' | 'raw' {
  const lower = ct.toLowerCase()
  if (lower.includes('json')) return 'json'
  if (lower.includes('xml')) return 'xml'
  if (lower.includes('html')) return 'html'
  if (lower.includes('text/plain')) return 'text'
  return 'raw'
}

function normalizeCandidateRequestId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || isMaskedSecretPlaceholder(trimmed)) return null
  return trimmed
}

export function parseHistorySnapshot(rec: DebugHistoryRecord): ParsedHistorySnapshot {
  try {
    const parsed = JSON.parse(rec.request_snapshot_json) as Record<string, unknown>
    const rawHeaders =
      parsed && typeof parsed.headers === 'object' && parsed.headers && !Array.isArray(parsed.headers)
        ? (parsed.headers as Record<string, unknown>)
        : {}
    let contentType = ''
    let simmockReqId: string | null = null
    let xReqId: string | null = null
    let genericReqId: string | null = null
    const headers: Array<[string, string]> = []
    for (const [k, v] of Object.entries(rawHeaders)) {
      const val = typeof v === 'string' ? v : String(v ?? '')
      const lower = k.toLowerCase()
      if (lower === 'content-type') contentType = val.toLowerCase()
      if (lower === 'simmock-request-id') {
        simmockReqId = simmockReqId ?? normalizeCandidateRequestId(val)
      } else if (lower === 'x-request-id') {
        xReqId = xReqId ?? normalizeCandidateRequestId(val)
      } else if (lower === 'request-id') {
        genericReqId = genericReqId ?? normalizeCandidateRequestId(val)
      }
      if (AUTO_HEADER_SKIP.has(lower)) continue
      if (isMaskedSecretPlaceholder(val)) continue
      if (val.trim().length === 0) continue
      headers.push([k, val])
    }
    const topLevelReqId = parsed ? normalizeCandidateRequestId(parsed.request_id) : null
    const requestId = simmockReqId ?? xReqId ?? genericReqId ?? topLevelReqId
    const bodyPreview = typeof parsed?.body_preview === 'string' ? parsed.body_preview : ''
    return { headers, bodyPreview, contentType, requestId }
  } catch {
    return { headers: [], bodyPreview: '', contentType: '', requestId: null }
  }
}

export function formatHistoryShortId(
  rec: Pick<DebugHistoryRecord, 'id'>,
  requestId: string | null,
  maxLen = 6,
): string {
  const raw = (requestId ?? '').trim() || rec.id.trim()
  if (!raw) return ''
  const stripped = raw.replace(/^(?:hist|dbg)-/i, '')
  return (stripped || raw).slice(0, maxLen)
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatHistoryTime(iso: string, groupKey: HistoryDayGroupKey): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const timePart = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  if (groupKey === 'earlier') {
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${timePart}`
  }
  return timePart
}

export function formatHistoryFullTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function buildHistoryTooltip(
  rec: DebugHistoryRecord,
  requestId: string | null,
  formatDuration: (ms: number) => string,
): string {
  const fullTime = formatHistoryFullTime(rec.created_at_utc)
  const statusLabel = rec.status_code !== null && rec.status_code !== undefined ? String(rec.status_code) : 'ERR'
  const latencyPart =
    rec.latency_ms !== null && rec.latency_ms !== undefined ? formatDuration(rec.latency_ms) : ''
  const line2Parts = [statusLabel, latencyPart, fullTime].filter(Boolean)
  const line3 = `Request ID: ${requestId || rec.id}`
  return [`${rec.method} ${rec.url}`, line2Parts.join(' · '), line3].join('\n')
}

export function buildHistoryTabTitle(rec: Pick<DebugHistoryRecord, 'method' | 'url'>): string {
  return rec.url.replace(/^https?:\/\//i, '').slice(0, 36) || rec.method || 'GET'
}

import type { ProtocolKind, SavedRequestSpec } from '../types/host.ts'

export interface SidebarHoverRect {
  left: number
  right: number
  top: number
  bottom: number
}

export interface HistoryHoverPayload {
  kind: 'history'
  method: string
  url: string
  statusCode: number | null
  statusTone: string
  latencyText: string | null
  sizeText: string | null
  fullTime: string
  requestId: string
  errorSummary: string | null
}

export interface CollectionHoverPayload {
  kind: 'collection'
  protocol: ProtocolKind
  method: string
  badgeLabel: string
  badgeTone: string
  name: string
  urlText: string
  directoryPath: string
  protocolLabel: string
  configChips: string[]
}

export type SidebarHoverCardPayload = HistoryHoverPayload | CollectionHoverPayload

export function placeSidebarHoverCard(
  anchorRect: SidebarHoverRect,
  sidebarRight: number,
  viewportW: number,
  viewportH: number,
  cardWidth = 340,
  cardHeight = 168,
): { left: number; top: number } {
  const gap = 8
  const margin = 8
  const bottomMargin = 10
  const maxLeft = Math.max(margin, viewportW - cardWidth - margin)
  const preferredLeft = Math.max(anchorRect.right, sidebarRight) + gap
  let left = preferredLeft
  if (preferredLeft + cardWidth > viewportW - margin) {
    const flippedLeft = anchorRect.left - cardWidth - gap
    left = flippedLeft >= margin ? flippedLeft : maxLeft
  }
  left = Math.min(Math.max(left, margin), maxLeft)

  const maxTop = Math.max(margin, viewportH - cardHeight - bottomMargin)
  const top = Math.min(Math.max(anchorRect.top - 4, margin), maxTop)
  return { left, top }
}

export function parseHistoryErrorSummary(
  errorJson: string | null | undefined,
  locale: 'zh-CN' | 'en-US',
): string | null {
  if (!errorJson) return null
  const trimmed = errorJson.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const zh = typeof parsed.message_zh === 'string' ? parsed.message_zh.trim() : ''
    const en = typeof parsed.message_en === 'string' ? parsed.message_en.trim() : ''
    const code = typeof parsed.code === 'string' ? parsed.code.trim() : ''
    const primary = locale === 'zh-CN' ? zh : en
    const fallback = locale === 'zh-CN' ? en : zh
    const result = primary || fallback || code
    return result || null
  } catch {
    return null
  }
}

export function formatCompactBytes(bytes: number | null | undefined): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return null
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export interface CollectionHoverChipLabels {
  params: string
  headers: string
  body: string
  auth: string
  assertions: string
}

export function buildCollectionHoverSummary(
  req: SavedRequestSpec,
  labels?: Partial<CollectionHoverChipLabels>,
): {
  urlText: string
  configChips: string[]
} {
  let urlText = req.url.trim()
  if (req.protocol === 'grpc') {
    const svc = req.grpc_service.trim()
    const mth = req.grpc_method.trim()
    const target = svc && mth ? `${svc}/${mth}` : svc || mth
    if (target) {
      urlText = urlText ? `${urlText} · ${target}` : target
    }
  }

  const configChips: string[] = []
  const paramsCount = req.params.filter((p) => p.enabled && p.key.trim().length > 0).length
  if (paramsCount > 0) configChips.push(`${labels?.params ?? 'Params'} ${paramsCount}`)

  const headersCount = req.headers.filter((h) => h.enabled && h.key.trim().length > 0).length
  if (headersCount > 0) configChips.push(`${labels?.headers ?? 'Headers'} ${headersCount}`)

  if (req.body_mode && req.body_mode !== 'none') {
    configChips.push(`${labels?.body ?? 'Body'} ${req.body_mode}`)
  }

  if (req.auth && req.auth.kind && req.auth.kind !== 'none') {
    configChips.push(`${labels?.auth ?? 'Auth'} ${req.auth.kind}`)
  }

  if (req.assertions.length > 0) {
    configChips.push(`${labels?.assertions ?? 'Assertions'} ${req.assertions.length}`)
  }

  return { urlText, configChips }
}

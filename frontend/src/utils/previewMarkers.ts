export interface MarkerLike {
  severity: 'warning' | 'error'
  message: string
  code?: string
  line?: number
  column?: number
  endLine?: number
  endColumn?: number
}

export interface PreviewLike {
  ok?: boolean
  mode?: string
  output?: string | null
}

export function isRenderOutputValidJson(output: string | null | undefined): boolean {
  if (typeof output !== 'string') return false
  const t = output.trim()
  if (!t) return false
  try {
    JSON.parse(t)
    return true
  } catch {
    return false
  }
}

export function filterMarkersForDisplay(
  markers: MarkerLike[],
  preview: PreviewLike | null | undefined,
  responseFormat: string,
): MarkerLike[] {
  const clean = !!preview?.ok
  const outputIsJson = isRenderOutputValidJson(preview?.output)
  return markers.filter((m) => {
    if (m.severity === 'warning') return true
    if (String(m.code || '') !== 'json_parse_error') return true
    if (!clean || responseFormat !== 'json') return true
    return !outputIsJson
  })
}

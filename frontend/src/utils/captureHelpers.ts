import type {
  CaptureBreakpointRule,
  CaptureEntryDetail,
  CaptureEntrySummary,
  CaptureTiming,
  CaptureUndoMeta,
  ClientAppKind,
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

export const CAPTURE_COLOR_MARKS = [
  'red',
  'amber',
  'green',
  'cyan',
  'blue',
  'purple',
] as const

export type CaptureColorMark = (typeof CAPTURE_COLOR_MARKS)[number]

export interface CaptureColorState {
  hostColors: Readonly<Record<string, CaptureColorMark>>
  entryColors: Readonly<Record<string, CaptureColorMark>>
}

export const UNKNOWN_CAPTURE_APP_KEY = '__unknown__'

export type CaptureAppIconCategory =
  | 'browser'
  | 'editor'
  | 'terminal'
  | 'api_tool'
  | 'replay'
  | 'remote'
  | 'desktop'
  | 'unknown'

export function normalizeCaptureHostKey(host: string): string {
  return host.trim().toLowerCase()
}

export function normalizeCaptureAppKey(appKey: string): string {
  return appKey.trim().toLowerCase()
}

export function resolveEntryAppKey(
  entry: Pick<CaptureEntrySummary, 'client_app_id' | 'client_app_kind'>,
): string {
  const raw = entry.client_app_id?.trim()
  if (raw) return raw
  if (entry.client_app_kind === 'replay') return 'simmock:replay'
  return UNKNOWN_CAPTURE_APP_KEY
}

export function resolveEntryAppKind(
  entry: Pick<CaptureEntrySummary, 'client_app_id' | 'client_app_kind'>,
): ClientAppKind {
  if (entry.client_app_kind) return entry.client_app_kind
  const raw = entry.client_app_id?.trim().toLowerCase() ?? ''
  if (raw.startsWith('remote:')) return 'remote_device'
  if (raw === 'simmock:replay') return 'replay'
  return raw ? 'local_app' : 'unknown'
}

export function resolveEntryAppLabel(
  entry: Pick<CaptureEntrySummary, 'client_app_id' | 'client_app_name' | 'client_app_kind'>,
  unknownLabel = 'Unknown',
): string {
  const name = entry.client_app_name?.trim()
  if (name) return name
  const kind = resolveEntryAppKind(entry)
  if (kind === 'replay') return 'SimMock'
  const rawId = entry.client_app_id?.trim()
  if (rawId && rawId.toLowerCase().startsWith('remote:')) {
    return rawId.slice('remote:'.length)
  }
  return unknownLabel
}

export function resolveAppIconCategory(
  appKey: string,
  appName: string,
  kind: ClientAppKind,
): CaptureAppIconCategory {
  if (kind === 'replay') return 'replay'
  if (kind === 'remote_device') return 'remote'
  if (kind === 'unknown' || normalizeCaptureAppKey(appKey) === UNKNOWN_CAPTURE_APP_KEY) {
    return 'unknown'
  }
  const haystack = `${appKey} ${appName}`.toLowerCase()
  if (
    /chrome|chromium|safari|firefox|edge|msedge|arc|brave|opera|webkit|browser/.test(haystack)
  ) {
    return 'browser'
  }
  if (/vscode|vs code|com\.microsoft\.vscode|cursor|intellij|webstorm|pycharm|goland|xcode|zed|sublime|fleet/.test(haystack)) {
    return 'editor'
  }
  if (/terminal|iterm|wezterm|alacritty|kitty|powershell|pwsh|bash|zsh|curl|wget|node|python|go |rust|cargo|httpie/.test(haystack)) {
    return 'terminal'
  }
  if (/postman|insomnia|apifox|hoppscotch|bruno|charles|proxyman|reqable|simmock/.test(haystack)) {
    return 'api_tool'
  }
  return 'desktop'
}

export function resolveEntryColorMark(
  entry: Pick<CaptureEntrySummary, 'id' | 'host'>,
  colors?: CaptureColorState,
): CaptureColorMark | null {
  if (!colors) return null
  const own = colors.entryColors[entry.id]
  if (own) return own
  const hostKey = normalizeCaptureHostKey(entry.host)
  if (!hostKey) return null
  return colors.hostColors[hostKey] ?? null
}

export interface CaptureClientFilter {
  keyword: string
  isRegex: boolean
  protocols: string[]
  resourceTypes: string[]
  methods: string[]
  statusGroups: string[]
  hostFocus: string | null
  hostFocusList: string[]
  appFocus: string | null
  appFocusList: string[]
  onlyReplayed: boolean
  onlyIntercepted: boolean
  colors: CaptureColorMark[]
  onlyMarked: boolean
}

export interface CaptureAppHostChild {
  host: string
  count: number
  errorCount: number
  interceptCount: number
}

export interface CaptureAppNode {
  key: string
  label: string
  kind: ClientAppKind
  count: number
  errorCount: number
  interceptCount: number
  iconCategory: CaptureAppIconCategory
  hosts: CaptureAppHostChild[]
}

export interface CaptureDomainNode {
  key: string
  scheme: string
  host: string
  port: number
  origins: string[]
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

export const CAPTURE_RESOURCE_TYPES = [
  'xhr',
  'doc',
  'css',
  'js',
  'font',
  'img',
  'media',
  'manifest',
  'ws',
  'sse',
  'wasm',
  'tunnel',
  'other',
] as const

export type CaptureResourceType = (typeof CAPTURE_RESOURCE_TYPES)[number]

/**
 * Normalizes canonical or legacy `resource_type` tokens to the DevTools-style enum.
 * Mirrors Rust `canonicalize_resource_type`.
 */
export function canonicalizeCaptureResourceType(
  raw: string,
  contentType = '',
): CaptureResourceType {
  const norm = raw.trim().toLowerCase()
  switch (norm) {
    case 'xhr':
    case 'fetch':
    case 'fetch/xhr':
    case 'json':
    case 'xml':
    case 'form':
      return 'xhr'
    case 'doc':
    case 'document':
    case 'html':
      return 'doc'
    case 'css':
    case 'stylesheet':
      return 'css'
    case 'js':
    case 'script':
      return 'js'
    case 'font':
      return 'font'
    case 'img':
    case 'image':
      return 'img'
    case 'media':
      return 'media'
    case 'manifest':
      return 'manifest'
    case 'ws':
    case 'websocket':
      return 'ws'
    case 'sse':
    case 'eventsource':
      return 'sse'
    case 'wasm':
      return 'wasm'
    case 'tunnel':
      return 'tunnel'
    case '':
    case 'other':
      return contentType.trim().toLowerCase() === 'tunnel' ? 'tunnel' : 'other'
    case 'bin':
      return 'other'
    default:
      return 'other'
  }
}

export function formatCaptureResourceTypeLabel(
  resourceType: string,
  contentType = '',
): string {
  const canon = canonicalizeCaptureResourceType(resourceType, contentType)
  return canon === 'xhr' ? 'fetch/xhr' : canon
}

export function formatCaptureResourceTypeTooltip(
  resourceType: string,
  contentType = '',
): string {
  const label = formatCaptureResourceTypeLabel(resourceType, contentType)
  const ct = contentType.trim()
  return ct ? `${label} · ${ct}` : label
}

function lookupHeaderCaseInsensitive(
  headers: Readonly<Record<string, string>>,
  name: string,
): string | null {
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return v.trim()
    }
  }
  return null
}

/**
 * Classifies a capture entry into a DevTools-style resource type (browser fallback / HAR import).
 * Mirrors Rust `classify_resource_type_with_context`.
 */
export function classifyCaptureResourceType(
  method: string,
  path: string,
  requestHeaders: Readonly<Record<string, string>>,
  contentType: string,
  resourceTypeHint?: string,
): CaptureResourceType {
  const ct = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  const pathClean = path.split('#')[0] ?? path
  const pathLower = (pathClean.split('?')[0] ?? pathClean).toLowerCase()

  if (ct.includes('event-stream')) return 'sse'
  if (ct === 'websocket') return 'ws'
  if (ct === 'tunnel' || method.toUpperCase() === 'CONNECT') return 'tunnel'
  if (ct === 'application/wasm' || pathLower.endsWith('.wasm')) return 'wasm'

  if (resourceTypeHint && resourceTypeHint.trim()) {
    const mapped = canonicalizeCaptureResourceType(resourceTypeHint, contentType)
    if (mapped !== 'other') return mapped
  }

  if (
    ct === 'application/manifest+json' ||
    pathLower.endsWith('.webmanifest') ||
    pathLower.endsWith('/manifest.json') ||
    pathLower === 'manifest.json'
  ) {
    return 'manifest'
  }

  const dest = lookupHeaderCaseInsensitive(requestHeaders, 'sec-fetch-dest')?.toLowerCase()
  if (dest) {
    switch (dest) {
      case 'empty': {
        const accept = lookupHeaderCaseInsensitive(requestHeaders, 'accept')?.toLowerCase() ?? ''
        return accept.includes('text/event-stream') ? 'sse' : 'xhr'
      }
      case 'document':
      case 'iframe':
      case 'frame':
      case 'fencedframe':
      case 'embed':
      case 'object':
        return 'doc'
      case 'style':
        return 'css'
      case 'script':
      case 'worker':
      case 'sharedworker':
      case 'serviceworker':
      case 'xslt':
        return 'js'
      case 'image':
        return 'img'
      case 'font':
        return 'font'
      case 'audio':
      case 'video':
      case 'track':
        return 'media'
      case 'manifest':
        return 'manifest'
    }
  }

  const xrw = lookupHeaderCaseInsensitive(requestHeaders, 'x-requested-with')
  if (xrw && xrw.toLowerCase() === 'xmlhttprequest') return 'xhr'

  if (ct.includes('json')) return 'xhr'
  if (ct.includes('html') || ct.includes('xhtml')) return 'doc'
  if (ct.includes('javascript') || ct.includes('ecmascript')) return 'js'
  if (ct.includes('css')) return 'css'
  if (ct.startsWith('image/')) return 'img'
  if (
    ct.startsWith('font/') ||
    ct.includes('font-woff') ||
    ct.includes('fontobject') ||
    ct.includes('truetype') ||
    ct.includes('opentype') ||
    ct === 'application/font-sfnt'
  ) {
    return 'font'
  }
  if (
    ct.startsWith('audio/') ||
    ct.startsWith('video/') ||
    ct.includes('mpegurl') ||
    ct.includes('dash+xml')
  ) {
    return 'media'
  }
  if (ct.includes('xml')) return 'xhr'
  if (
    ct.includes('x-www-form-urlencoded') ||
    ct.includes('multipart/form-data') ||
    ct.includes('grpc') ||
    ct.includes('protobuf')
  ) {
    return 'xhr'
  }

  if (pathLower.endsWith('.js') || pathLower.endsWith('.mjs') || pathLower.endsWith('.cjs')) {
    return 'js'
  }
  if (pathLower.endsWith('.css')) return 'css'
  if (
    pathLower.endsWith('.png') ||
    pathLower.endsWith('.jpg') ||
    pathLower.endsWith('.jpeg') ||
    pathLower.endsWith('.gif') ||
    pathLower.endsWith('.webp') ||
    pathLower.endsWith('.svg') ||
    pathLower.endsWith('.ico') ||
    pathLower.endsWith('.avif') ||
    pathLower.endsWith('.bmp')
  ) {
    return 'img'
  }
  if (
    pathLower.endsWith('.woff2') ||
    pathLower.endsWith('.woff') ||
    pathLower.endsWith('.ttf') ||
    pathLower.endsWith('.otf') ||
    pathLower.endsWith('.eot')
  ) {
    return 'font'
  }
  if (
    pathLower.endsWith('.mp4') ||
    pathLower.endsWith('.webm') ||
    pathLower.endsWith('.mov') ||
    pathLower.endsWith('.m4v') ||
    pathLower.endsWith('.mp3') ||
    pathLower.endsWith('.wav') ||
    pathLower.endsWith('.ogg') ||
    pathLower.endsWith('.m4a') ||
    pathLower.endsWith('.flac') ||
    pathLower.endsWith('.aac') ||
    pathLower.endsWith('.m3u8') ||
    pathLower.endsWith('.mpd')
  ) {
    return 'media'
  }
  if (pathLower.endsWith('.html') || pathLower.endsWith('.htm')) return 'doc'
  if (pathLower.endsWith('.json')) return 'xhr'

  if (!ct || ct === 'text/plain') {
    const accept = lookupHeaderCaseInsensitive(requestHeaders, 'accept')?.toLowerCase() ?? ''
    if (accept.includes('text/event-stream')) return 'sse'
    if (accept.includes('application/json') && !accept.includes('text/html')) return 'xhr'

    const reqCt = lookupHeaderCaseInsensitive(requestHeaders, 'content-type')?.toLowerCase() ?? ''
    if (
      reqCt.includes('json') ||
      reqCt.includes('xml') ||
      reqCt.includes('x-www-form-urlencoded') ||
      reqCt.includes('multipart/form-data') ||
      reqCt.includes('graphql') ||
      reqCt.includes('protobuf') ||
      reqCt.includes('grpc')
    ) {
      return 'xhr'
    }
    const methodUpper = method.toUpperCase()
    if (
      methodUpper === 'POST' ||
      methodUpper === 'PUT' ||
      methodUpper === 'PATCH' ||
      methodUpper === 'DELETE'
    ) {
      return 'xhr'
    }
    if (
      methodUpper === 'OPTIONS' &&
      (lookupHeaderCaseInsensitive(requestHeaders, 'origin') !== null ||
        lookupHeaderCaseInsensitive(requestHeaders, 'access-control-request-method') !== null)
    ) {
      return 'xhr'
    }
  }

  return 'other'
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
    hostFocusList: [],
    appFocus: null,
    appFocusList: [],
    onlyReplayed: false,
    onlyIntercepted: false,
    colors: [],
    onlyMarked: false,
  }
}

const SHARED_TEXT_ENCODER = new TextEncoder()
const entryMetaCache = new WeakMap<
  CaptureEntrySummary,
  { fullUrl: string; fullUrlLower: string; hostLower: string }
>()

function getCachedEntryMeta(item: CaptureEntrySummary): {
  fullUrl: string
  fullUrlLower: string
  hostLower: string
} {
  let cached = entryMetaCache.get(item)
  if (!cached) {
    const fullUrl = buildCaptureFullUrl(item)
    cached = {
      fullUrl,
      fullUrlLower: fullUrl.toLowerCase(),
      hostLower: normalizeCaptureHostKey(item.host),
    }
    entryMetaCache.set(item, cached)
  }
  return cached
}

function formatCaptureOrigin(scheme: string, host: string, port: number): string {
  const normScheme = scheme.trim().toLowerCase()
  const trimmedHost = host.trim()
  const isDefault =
    (normScheme === 'https' && port === 443) ||
    (normScheme === 'http' && port === 80) ||
    (normScheme === 'wss' && port === 443) ||
    (normScheme === 'ws' && port === 80)
  const hostFmt =
    trimmedHost.includes(':') && !trimmedHost.startsWith('[')
      ? `[${trimmedHost}]`
      : trimmedHost
  const authority = isDefault ? hostFmt : `${hostFmt}:${port}`
  return `${normScheme}://${authority}`
}

export function buildCaptureFullUrl(summary: CaptureEntrySummary): string {
  const origin = formatCaptureOrigin(summary.scheme, summary.host, summary.port)
  const pathPart = summary.path || '/'
  return summary.query_string
    ? `${origin}${pathPart}?${summary.query_string}`
    : `${origin}${pathPart}`
}

export function filterCaptureEntries(
  entries: CaptureEntrySummary[],
  filter: CaptureClientFilter,
  colors?: CaptureColorState,
): CaptureEntrySummary[] {
  const kw = filter.keyword.trim()
  const focusedHostSet = new Set<string>()
  if (filter.hostFocusList?.length) {
    for (const h of filter.hostFocusList) {
      const norm = h.trim().toLowerCase()
      if (norm) focusedHostSet.add(norm)
    }
  }
  const hostFocusLower = filter.hostFocus?.trim().toLowerCase() || ''
  if (hostFocusLower) {
    focusedHostSet.add(hostFocusLower)
  }
  const hasHostFocus = focusedHostSet.size > 0
  const focusedAppSet = new Set<string>()
  if (filter.appFocusList?.length) {
    for (const a of filter.appFocusList) {
      const norm = normalizeCaptureAppKey(a)
      if (norm) focusedAppSet.add(norm)
    }
  }
  const appFocusLower = filter.appFocus ? normalizeCaptureAppKey(filter.appFocus) : ''
  if (appFocusLower) {
    focusedAppSet.add(appFocusLower)
  }
  const hasAppFocus = focusedAppSet.size > 0
  const hasColors = filter.onlyMarked || filter.colors.length > 0
  if (
    !kw &&
    !hasHostFocus &&
    !hasAppFocus &&
    !filter.onlyReplayed &&
    !filter.onlyIntercepted &&
    !hasColors &&
    filter.protocols.length === 0 &&
    filter.resourceTypes.length === 0 &&
    filter.methods.length === 0 &&
    filter.statusGroups.length === 0
  ) {
    return entries
  }

  let regex: RegExp | null = null
  if (kw && filter.isRegex) {
    try {
      regex = new RegExp(kw, 'i')
    } catch {
      return []
    }
  }
  const kwLower = kw.toLowerCase()
  const protoSet =
    filter.protocols.length > 0
      ? new Set(filter.protocols.map((p) => p.toLowerCase()))
      : null
  const typeSet =
    filter.resourceTypes.length > 0
      ? new Set(filter.resourceTypes.map((t) => canonicalizeCaptureResourceType(t)))
      : null
  const methodSet =
    filter.methods.length > 0
      ? new Set(filter.methods.map((m) => m.toUpperCase()))
      : null
  const statusSet =
    filter.statusGroups.length > 0
      ? new Set(filter.statusGroups.map((s) => s.toLowerCase()))
      : null
  const colorSet = filter.colors.length > 0 ? new Set(filter.colors) : null

  const out: CaptureEntrySummary[] = []
  for (const item of entries) {
    if (hasHostFocus && !focusedHostSet.has(getCachedEntryMeta(item).hostLower)) continue
    if (hasAppFocus && !focusedAppSet.has(normalizeCaptureAppKey(resolveEntryAppKey(item)))) continue
    if (filter.onlyReplayed && !item.is_replay) continue
    if (filter.onlyIntercepted && !item.intercepted_phase) continue
    if (hasColors) {
      const color = resolveEntryColorMark(item, colors)
      if (filter.onlyMarked && !color) continue
      if (colorSet && (!color || !colorSet.has(color))) continue
    }
    if (protoSet && !protoSet.has(item.scheme.toLowerCase())) continue
    if (typeSet && !typeSet.has(canonicalizeCaptureResourceType(item.resource_type, item.content_type))) continue
    if (methodSet && !methodSet.has(item.method.toUpperCase())) continue

    if (statusSet) {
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
      const meta = getCachedEntryMeta(item)
      if (regex) {
        if (!regex.test(meta.fullUrl) && !regex.test(item.method)) continue
      } else if (
        !meta.fullUrlLower.includes(kwLower) &&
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
      origins: Set<string>
      count: number
      errorCount: number
      interceptCount: number
    }
  >()

  for (const item of entries) {
    const hostLower = getCachedEntryMeta(item).hostLower
    const key = hostLower
    let node = byHost.get(key)
    if (!node) {
      node = {
        scheme: item.scheme,
        host: item.host.trim() || item.host,
        port: item.port,
        origins: new Set(),
        count: 0,
        errorCount: 0,
        interceptCount: 0,
      }
      byHost.set(key, node)
    }
    node.origins.add(formatCaptureOrigin(item.scheme, hostLower, item.port))
    node.count += 1
    const isErr = item.error_code !== null || (item.status_code !== null && item.status_code >= 400)
    if (isErr) node.errorCount += 1
    if (item.intercepted_phase !== null) node.interceptCount += 1
  }

  return Array.from(byHost.entries())
    .map(([key, node]) => ({
      key,
      scheme: node.scheme,
      host: node.host,
      port: node.port,
      origins: Array.from(node.origins).sort(),
      count: node.count,
      errorCount: node.errorCount,
      interceptCount: node.interceptCount,
      paths: [],
    }))
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

function appGroupRank(kind: ClientAppKind): number {
  if (kind === 'local_app' || kind === 'replay') return 0
  if (kind === 'remote_device') return 1
  return 2
}

export function buildAppTree(
  entries: CaptureEntrySummary[],
  unknownLabel = 'Unknown',
): CaptureAppNode[] {
  const byApp = new Map<
    string,
    {
      key: string
      label: string
      kind: ClientAppKind
      count: number
      errorCount: number
      interceptCount: number
      hosts: Map<string, CaptureAppHostChild>
    }
  >()

  for (const item of entries) {
    const appKey = resolveEntryAppKey(item)
    const appKeyNorm = normalizeCaptureAppKey(appKey)
    const kind = resolveEntryAppKind(item)
    const label = resolveEntryAppLabel(item, unknownLabel)
    let node = byApp.get(appKeyNorm)
    if (!node) {
      node = {
        key: appKey,
        label,
        kind,
        count: 0,
        errorCount: 0,
        interceptCount: 0,
        hosts: new Map(),
      }
      byApp.set(appKeyNorm, node)
    } else if (
      node.label === unknownLabel &&
      label !== unknownLabel
    ) {
      node.label = label
    }
    node.count += 1
    const isErr = item.error_code !== null || (item.status_code !== null && item.status_code >= 400)
    if (isErr) node.errorCount += 1
    if (item.intercepted_phase !== null) node.interceptCount += 1

    const hostLower = getCachedEntryMeta(item).hostLower
    let child = node.hosts.get(hostLower)
    if (!child) {
      child = {
        host: item.host,
        count: 0,
        errorCount: 0,
        interceptCount: 0,
      }
      node.hosts.set(hostLower, child)
    }
    child.count += 1
    if (isErr) child.errorCount += 1
    if (item.intercepted_phase !== null) child.interceptCount += 1
  }

  return Array.from(byApp.values())
    .map((node) => ({
      key: node.key,
      label: node.label,
      kind: node.kind,
      count: node.count,
      errorCount: node.errorCount,
      interceptCount: node.interceptCount,
      iconCategory: resolveAppIconCategory(node.key, node.label, node.kind),
      hosts: Array.from(node.hosts.values()).sort(
        (a, b) => b.count - a.count || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0),
      ),
    }))
    .sort((a, b) => {
      const rankDiff = appGroupRank(a.kind) - appGroupRank(b.kind)
      if (rankDiff !== 0) return rankDiff
      return b.count - a.count || a.label.localeCompare(b.label)
    })
}

export function isSensitiveHeaderName(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    SENSITIVE_CAPTURE_HEADERS.has(lower) ||
    lower.includes('secret') ||
    lower.includes('token') ||
    lower.includes('password') ||
    lower.includes('passwd') ||
    lower.includes('api-key') ||
    lower.includes('api_key') ||
    lower.includes('apikey') ||
    lower.includes('credential') ||
    lower.includes('private-key') ||
    lower.includes('private_key') ||
    lower.includes('session') ||
    lower.includes('authenticate')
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
  const method = detail.summary.method.toUpperCase()
  const safeMethod = /^[A-Z]+$/.test(method)
    ? method
    : shellEscapePosix(method)
  const parts: string[] = [`curl -X ${safeMethod} ${shellEscapePosix(url)}`]

  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower.startsWith(':') || lower === 'host' || lower === 'content-length' || lower === 'transfer-encoding') {
      continue
    }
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
      const targetChars = Math.ceil(maxBytes / 3) * 4
      let cleaned = ''
      for (let i = 0; i < raw.length && cleaned.length < targetChars; i += 1) {
        const ch = raw[i]
        if (ch !== '\n' && ch !== '\r' && ch !== ' ' && ch !== '\t') {
          cleaned += ch
        }
      }
      const paddedLen = cleaned.length - (cleaned.length % 4)
      const binary = atob(paddedLen >= 4 ? cleaned.slice(0, paddedLen) : cleaned)
      const len = Math.min(binary.length, maxBytes)
      bytes = new Uint8Array(len)
      for (let i = 0; i < len; i += 1) {
        bytes[i] = binary.charCodeAt(i)
      }
    } catch {
      return raw.slice(0, maxBytes)
    }
  } else {
    const sliced = raw.length > maxBytes ? raw.slice(0, maxBytes) : raw
    const encoded = SHARED_TEXT_ENCODER.encode(sliced)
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
  const MAX_LINES = 1500
  const rawA = before.split(/\r?\n/)
  const rawB = after.split(/\r?\n/)
  const aLines = rawA.length > MAX_LINES ? rawA.slice(0, MAX_LINES) : rawA
  const bLines = rawB.length > MAX_LINES ? rawB.slice(0, MAX_LINES) : rawB

  let prefix = 0
  const minLen = Math.min(aLines.length, bLines.length)
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) {
    prefix += 1
  }

  let suffix = 0
  while (
    suffix < aLines.length - prefix &&
    suffix < bLines.length - prefix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const out: CaptureDiffLine[] = []
  for (let i = 0; i < prefix; i += 1) {
    out.push({ kind: 'same', text: aLines[i], leftLine: i + 1, rightLine: i + 1 })
  }

  const aMidLen = aLines.length - prefix - suffix
  const bMidLen = bLines.length - prefix - suffix
  if (aMidLen > 0 || bMidLen > 0) {
    if (aMidLen === 0) {
      for (let j = 0; j < bMidLen; j += 1) {
        out.push({ kind: 'added', text: bLines[prefix + j], leftLine: null, rightLine: prefix + j + 1 })
      }
    } else if (bMidLen === 0) {
      for (let i = 0; i < aMidLen; i += 1) {
        out.push({ kind: 'removed', text: aLines[prefix + i], leftLine: prefix + i + 1, rightLine: null })
      }
    } else if (aMidLen * bMidLen <= 250_000) {
      // Exact LCS dynamic programming for clean minimal line diffs.
      const cols = bMidLen + 1
      const dp = new Int32Array((aMidLen + 1) * cols)
      for (let i = aMidLen - 1; i >= 0; i -= 1) {
        const rowOff = i * cols
        const nextRowOff = (i + 1) * cols
        const lineA = aLines[prefix + i]
        for (let j = bMidLen - 1; j >= 0; j -= 1) {
          if (lineA === bLines[prefix + j]) {
            dp[rowOff + j] = dp[nextRowOff + j + 1] + 1
          } else {
            const down = dp[nextRowOff + j]
            const right = dp[rowOff + j + 1]
            dp[rowOff + j] = down >= right ? down : right
          }
        }
      }
      let i = 0
      let j = 0
      while (i < aMidLen && j < bMidLen) {
        if (aLines[prefix + i] === bLines[prefix + j]) {
          out.push({
            kind: 'same',
            text: aLines[prefix + i],
            leftLine: prefix + i + 1,
            rightLine: prefix + j + 1,
          })
          i += 1
          j += 1
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          out.push({
            kind: 'removed',
            text: aLines[prefix + i],
            leftLine: prefix + i + 1,
            rightLine: null,
          })
          i += 1
        } else {
          out.push({
            kind: 'added',
            text: bLines[prefix + j],
            leftLine: null,
            rightLine: prefix + j + 1,
          })
          j += 1
        }
      }
      while (i < aMidLen) {
        out.push({ kind: 'removed', text: aLines[prefix + i], leftLine: prefix + i + 1, rightLine: null })
        i += 1
      }
      while (j < bMidLen) {
        out.push({ kind: 'added', text: bLines[prefix + j], leftLine: null, rightLine: prefix + j + 1 })
        j += 1
      }
    } else {
      // Bounded fallback for very large diverging diffs to keep UI responsive.
      for (let i = 0; i < aMidLen; i += 1) {
        out.push({ kind: 'removed', text: aLines[prefix + i], leftLine: prefix + i + 1, rightLine: null })
      }
      for (let j = 0; j < bMidLen; j += 1) {
        out.push({ kind: 'added', text: bLines[prefix + j], leftLine: null, rightLine: prefix + j + 1 })
      }
    }
  }

  for (let s = 0; s < suffix; s += 1) {
    const ai = aLines.length - suffix + s
    const bi = bLines.length - suffix + s
    out.push({ kind: 'same', text: aLines[ai], leftLine: ai + 1, rightLine: bi + 1 })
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
  const totalHeight = total * rowHeight
  const safeHeight = Math.max(rowHeight, viewportHeight)
  const maxScroll = Math.max(0, totalHeight - safeHeight)
  const safeScroll = Math.min(Math.max(0, scrollTop), maxScroll)
  const visibleStart = Math.floor(safeScroll / rowHeight)
  const visibleCount = Math.ceil(safeHeight / rowHeight)
  const startIndex = Math.max(0, visibleStart - overscan)
  const endIndex = Math.min(total, visibleStart + visibleCount + overscan)
  return {
    startIndex,
    endIndex,
    offsetTop: startIndex * rowHeight,
    totalHeight,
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
    const hashIdx = trimmed.indexOf('#')
    const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed
    const qIdx = beforeHash.indexOf('?')
    if (qIdx < 0) return []
    const queryStr = beforeHash.slice(qIdx + 1)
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
    if (!row.key.trim()) continue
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
    if (!row.key.trim()) continue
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
  const hostFmt =
    entry.host.includes(':') && !entry.host.startsWith('[')
      ? `[${entry.host}]`
      : entry.host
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
      // Only match dedicated single-method rules so broad user rules are never overwritten/deleted.
      return rule.methods.length === 1 && rule.methods[0].trim().toUpperCase() === method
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

export function formatCaptureUndoLabel(
  meta: CaptureUndoMeta,
  translate: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (meta.action_kind === 'clear_all') {
    return translate('undo.captureClearAll', { count: meta.affected_count })
  }
  if (meta.action_kind === 'delete_by_host') {
    return translate('undo.captureDeleteHost', {
      host: meta.host ?? '',
      count: meta.affected_count,
    })
  }
  if (meta.action_kind === 'mark_host_color') {
    return translate('undo.captureMarkHostColor', { host: meta.host ?? '' })
  }
  if (meta.action_kind === 'mark_hosts_color') {
    return translate('undo.captureMarkHostsColor', { count: meta.affected_count })
  }
  if (meta.action_kind === 'mark_entry_color') {
    return translate('undo.captureMarkEntryColor')
  }
  if (meta.action_kind === 'mark_entries_color') {
    return translate('undo.captureMarkEntriesColor', { count: meta.affected_count })
  }
  if (meta.action_kind === 'clear_all_marks') {
    return translate('undo.captureClearAllMarks', { count: meta.affected_count })
  }
  return translate('undo.captureDeleteEntries', { count: meta.affected_count })
}

export type CaptureTimingSegmentKey =
  | 'dns'
  | 'tcp'
  | 'tls'
  | 'ttfb'
  | 'download'
  | 'overhead'

export interface CaptureTimingSegment {
  key: CaptureTimingSegmentKey
  label: string
  ms: number
  pct: number
}

export interface CaptureTimingLabels {
  dns: string
  tcp: string
  tls: string
  ttfb: string
  download: string
  overhead: string
}

export function buildCaptureTimingSegments(
  timing: CaptureTiming | null | undefined,
  labels: CaptureTimingLabels,
): CaptureTimingSegment[] {
  if (!timing) return []
  const safe = (v: number): number => (Number.isFinite(v) && v > 0 ? v : 0)
  const dns = safe(timing.dns_ms)
  const tcp = safe(timing.tcp_ms)
  const tls = safe(timing.tls_ms)
  const ttfb = safe(timing.ttfb_ms)
  const download = safe(timing.download_ms)
  const total = safe(timing.total_ms)
  const networkSum = dns + tcp + tls + ttfb + download
  const overhead = Math.max(0, total - networkSum)
  const showOverhead = overhead >= 0.05 || (networkSum === 0 && overhead > 0)
  const totalShown = showOverhead ? networkSum + overhead : networkSum
  const pctOf = (ms: number): number => (totalShown > 0 ? (ms / totalShown) * 100 : 0)

  const segments: CaptureTimingSegment[] = [
    { key: 'dns', label: labels.dns, ms: dns, pct: pctOf(dns) },
    { key: 'tcp', label: labels.tcp, ms: tcp, pct: pctOf(tcp) },
    { key: 'tls', label: labels.tls, ms: tls, pct: pctOf(tls) },
    { key: 'ttfb', label: labels.ttfb, ms: ttfb, pct: pctOf(ttfb) },
    { key: 'download', label: labels.download, ms: download, pct: pctOf(download) },
  ]
  if (showOverhead) {
    segments.push({ key: 'overhead', label: labels.overhead, ms: overhead, pct: pctOf(overhead) })
  }
  return segments
}

export type CaptureFacetKey = 'protocols' | 'resourceTypes' | 'statusGroups' | 'methods'

export const CAPTURE_FACET_KEYS: readonly CaptureFacetKey[] = [
  'protocols',
  'resourceTypes',
  'statusGroups',
  'methods',
] as const

export function toggleCaptureFacetValue(
  filter: CaptureClientFilter,
  key: CaptureFacetKey,
  value: string,
): CaptureClientFilter {
  const normalized = value.trim()
  if (!normalized) return filter
  const current = filter[key]
  const exists = current.includes(normalized)
  const nextValues = exists
    ? current.filter((item) => item !== normalized)
    : [...current, normalized]
  return {
    ...filter,
    [key]: nextValues,
  }
}

export function clearCaptureFacetCategory(
  filter: CaptureClientFilter,
  key: CaptureFacetKey,
): CaptureClientFilter {
  if (filter[key].length === 0) return filter
  return {
    ...filter,
    [key]: [],
  }
}

export function clearAllCaptureFacets(filter: CaptureClientFilter): CaptureClientFilter {
  if (
    filter.protocols.length === 0 &&
    filter.resourceTypes.length === 0 &&
    filter.statusGroups.length === 0 &&
    filter.methods.length === 0
  ) {
    return filter
  }
  return {
    ...filter,
    protocols: [],
    resourceTypes: [],
    statusGroups: [],
    methods: [],
  }
}

export function countActiveCaptureFacets(
  filter: Pick<CaptureClientFilter, CaptureFacetKey>,
): number {
  return (
    filter.protocols.length +
    filter.resourceTypes.length +
    filter.statusGroups.length +
    filter.methods.length
  )
}

export interface FacetPopoverRect {
  left: number
  top: number
  bottom: number
  width: number
}

export function computeFacetPopoverPosition(
  triggerRect: FacetPopoverRect,
  viewport: { width: number; height: number },
  popoverSize: { width: number; height: number },
  options?: { align?: 'start' | 'center' },
): { left: number; top: number; placement: 'bottom' | 'top' } {
  const margin = 8
  const gap = 4
  const maxLeft = Math.max(margin, viewport.width - popoverSize.width - margin)
  const preferredLeft =
    options?.align === 'center'
      ? Math.round(triggerRect.left + (triggerRect.width - popoverSize.width) / 2)
      : triggerRect.left
  const left = Math.min(Math.max(margin, preferredLeft), maxLeft)
  const spaceBelow = viewport.height - triggerRect.bottom - margin
  const spaceAbove = triggerRect.top - margin
  if (spaceBelow < popoverSize.height + gap && spaceAbove > spaceBelow) {
    return {
      left,
      top: Math.max(margin, triggerRect.top - popoverSize.height - gap),
      placement: 'top',
    }
  }
  const maxTop = Math.max(margin, viewport.height - popoverSize.height - margin)
  return {
    left,
    top: Math.min(Math.max(margin, triggerRect.bottom + gap), maxTop),
    placement: 'bottom',
  }
}

export const THROTTLE_MAX_LATENCY_MS = 10_000
export const THROTTLE_MAX_KBPS = 100_000

export interface CustomThrottleValues {
  latencyMs: number
  downloadKbps: number
  uploadKbps: number
}

export type CustomThrottleValidationError =
  | 'invalid_latency'
  | 'invalid_download'
  | 'invalid_upload'

export const CAPTURE_THROTTLE_PRESET_SPECS = {
  off: { latencyMs: 0, downloadKbps: 0, uploadKbps: 0 },
  fast4g: { latencyMs: 40, downloadKbps: 4096, uploadKbps: 1536 },
  regular3g: { latencyMs: 120, downloadKbps: 750, uploadKbps: 250 },
  slow3g: { latencyMs: 300, downloadKbps: 250, uploadKbps: 100 },
  high_latency: { latencyMs: 600, downloadKbps: 0, uploadKbps: 0 },
} as const satisfies Record<string, CustomThrottleValues>

function parseNonNegativeIntField(raw: string, max: number): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return 0
  if (!/^\d+$/.test(trimmed)) return null
  const num = Number(trimmed)
  if (!Number.isSafeInteger(num) || num < 0 || num > max) return null
  return num
}

export function parseCustomThrottleDraft(draft: {
  latencyMs: string
  downloadKbps: string
  uploadKbps: string
}): { ok: true; value: CustomThrottleValues } | { ok: false; error: CustomThrottleValidationError } {
  const latencyMs = parseNonNegativeIntField(draft.latencyMs, THROTTLE_MAX_LATENCY_MS)
  if (latencyMs === null) {
    return { ok: false, error: 'invalid_latency' }
  }
  const downloadKbps = parseNonNegativeIntField(draft.downloadKbps, THROTTLE_MAX_KBPS)
  if (downloadKbps === null) {
    return { ok: false, error: 'invalid_download' }
  }
  const uploadKbps = parseNonNegativeIntField(draft.uploadKbps, THROTTLE_MAX_KBPS)
  if (uploadKbps === null) {
    return { ok: false, error: 'invalid_upload' }
  }
  return {
    ok: true,
    value: { latencyMs, downloadKbps, uploadKbps },
  }
}

export function formatCustomThrottleSummary(values: CustomThrottleValues): string {
  const parts: string[] = []
  if (values.latencyMs > 0) parts.push(`${values.latencyMs}ms`)
  if (values.downloadKbps > 0) parts.push(`↓${values.downloadKbps}KB/s`)
  if (values.uploadKbps > 0) parts.push(`↑${values.uploadKbps}KB/s`)
  return parts.join(' · ')
}

export function formatCustomThrottleCompactSummary(values: CustomThrottleValues): string {
  const parts: string[] = []
  if (values.latencyMs > 0) parts.push(`${values.latencyMs}ms`)
  if (values.downloadKbps > 0 && values.uploadKbps > 0) {
    parts.push(`↓${values.downloadKbps}/↑${values.uploadKbps}KB/s`)
  } else if (values.downloadKbps > 0) {
    parts.push(`↓${values.downloadKbps}KB/s`)
  } else if (values.uploadKbps > 0) {
    parts.push(`↑${values.uploadKbps}KB/s`)
  }
  return parts.join(' · ')
}

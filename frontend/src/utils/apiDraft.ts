import type {
  ApiSpec,
  AssertionSpec,
  ExampleStub,
  ImportDiagnostic,
  ImportFormat,
  ImportReport,
  JsonValue,
  ProtocolKind,
  ScenarioStepKind,
  ScenarioStepSpec,
  SkippedScriptReport,
} from '../types/contracts.ts'

export interface KvRow {
  id: string
  key: string
  value: string
  enabled: boolean
  description?: string
}

export type ProtocolBadgeTone =
  | 'get'
  | 'post'
  | 'put'
  | 'patch'
  | 'delete'
  | 'head'
  | 'options'
  | 'graphql'
  | 'sse'
  | 'websocket'
  | 'grpc'
  | 'neutral'

export interface ProtocolBadgeMeta {
  label: string
  tone: ProtocolBadgeTone
  protocol: ProtocolKind
}

export interface ImportReportSummary {
  format: ImportFormat
  totalApis: number
  totalExamples: number
  totalDirectories: number
  totalEnvironments: number
  totalAssets: number
  skippedItemsCount: number
  skippedScriptsCount: number
  warningCount: number
  infoCount: number
  hasSkippedScripts: boolean
  hasWarnings: boolean
  skippedScriptsByApi: Record<string, SkippedScriptReport[]>
  skippedScripts: SkippedScriptReport[]
  diagnostics: ImportDiagnostic[]
}

let kvRowSeq = 1
let stepIdSeq = 1

export function createKvRow(
  key = '',
  value = '',
  enabled = true,
  description?: string,
): KvRow {
  const row: KvRow = {
    id: `kv-${kvRowSeq++}`,
    key,
    value,
    enabled,
  }
  if (description !== undefined) {
    row.description = description
  }
  return row
}

export function headersRecordFromKvRows(rows: KvRow[]): Record<string, string> {
  const nextHeaders: Record<string, string> = {}
  for (const row of rows) {
    if (!row.enabled) continue
    const k = row.key.trim()
    if (!k) continue
    nextHeaders[k] = row.value
  }
  return nextHeaders
}

function areHeaderRecordsEqual(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const k of aKeys) {
    if (!(k in b) || a[k] !== b[k]) return false
  }
  return true
}

export function reconcileHeaderKvRows(
  current: KvRow[],
  incoming: Record<string, string> | undefined,
  reset: boolean,
): KvRow[] {
  const target = incoming ?? {}
  if (!reset && areHeaderRecordsEqual(headersRecordFromKvRows(current), target)) {
    return current
  }
  const poolByKey = new Map<string, KvRow[]>()
  if (!reset) {
    for (const row of current) {
      const key = row.key.trim()
      if (!key) continue
      const bucket = poolByKey.get(key)
      if (bucket) bucket.push(row)
      else poolByKey.set(key, [row])
    }
  }
  return Object.entries(target).map(([k, v]) => {
    const bucket = poolByKey.get(k.trim())
    const reused = bucket?.shift()
    if (reused) {
      return { ...reused, key: k, value: v, enabled: true }
    }
    return createKvRow(k, v, true)
  })
}

export const HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const

export const SSE_METHODS = ['GET', 'POST'] as const

const GRAPHQL_METHODS = ['POST', 'GET'] as const
const WEBSOCKET_METHODS = ['GET'] as const
const GRPC_METHODS = ['POST'] as const

export function defaultMethodForProtocol(protocol: ProtocolKind): string {
  switch (protocol) {
    case 'graphql':
    case 'grpc':
      return 'POST'
    case 'sse':
    case 'websocket':
    case 'http':
    default:
      return 'GET'
  }
}

export function allowedMethodsForProtocol(protocol: ProtocolKind): readonly string[] {
  switch (protocol) {
    case 'sse':
      return SSE_METHODS
    case 'graphql':
      return GRAPHQL_METHODS
    case 'websocket':
      return WEBSOCKET_METHODS
    case 'grpc':
      return GRPC_METHODS
    case 'http':
    default:
      return HTTP_METHODS
  }
}

export function normalizeMethodForProtocol(
  protocol: ProtocolKind,
  method?: string | null,
): string {
  const upper = (method ?? '').trim().toUpperCase()
  return allowedMethodsForProtocol(protocol).includes(upper)
    ? upper
    : defaultMethodForProtocol(protocol)
}

/**
 * Canonical API key aligned 1:1 with Rust `host_runtime.rs` `api_matches_key`
 * protocol-qualified form: `{protocol}:{METHOD}:{path}`.
 */
export function computeApiKey(api: Pick<ApiSpec, 'protocol' | 'method' | 'path'>): string {
  const protocol = api.protocol
  const method = api.method.trim().toUpperCase()
  return `${protocol}:${method}:${api.path}`
}

const TEMPLATE_TOKEN_RE = /(\$\{[^}]*\}|\{\{[^}]*\}\})/g

function safeDecodeLiteralSegment(segment: string): string {
  const withSpaces = segment.replace(/\+/g, ' ')
  try {
    return decodeURIComponent(withSpaces)
  } catch {
    return withSpaces.replace(/(?:%[0-9A-Fa-f]{2})+/g, (encoded) => {
      try {
        return decodeURIComponent(encoded)
      } catch {
        return encoded
      }
    })
  }
}

function safeDecodeQueryComponent(raw: string): string {
  if (!raw) return ''
  const parts = raw.split(TEMPLATE_TOKEN_RE)
  return parts
    .map((part) => {
      if (!part) return ''
      if (
        (part.startsWith('${') && part.endsWith('}')) ||
        (part.startsWith('{{') && part.endsWith('}}'))
      ) {
        return part
      }
      return safeDecodeLiteralSegment(part)
    })
    .join('')
}

function encodeQueryPartPreservingTemplates(raw: string): string {
  if (!raw) return ''
  const parts = raw.split(TEMPLATE_TOKEN_RE)
  return parts
    .map((part) => {
      if (!part) return ''
      if (
        (part.startsWith('${') && part.endsWith('}')) ||
        (part.startsWith('{{') && part.endsWith('}}'))
      ) {
        return part
      }
      return encodeURIComponent(part)
    })
    .join('')
}

function splitUrlParts(url: string): { base: string; query: string | null; hash: string } {
  const hashIdx = url.indexOf('#')
  const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : ''
  const qIdx = beforeHash.indexOf('?')
  if (qIdx < 0) {
    return { base: beforeHash, query: null, hash }
  }
  return {
    base: beforeHash.slice(0, qIdx),
    query: beforeHash.slice(qIdx + 1),
    hash,
  }
}

/**
 * Pure URL -> Query Params parser that handles relative paths, duplicate keys,
 * and SimMock/Mustache template placeholders (`${vars.*}`, `{{env}}`) without
 * relying on `new URL()`.
 */
export function parseQueryParamsFromUrl(url: string): KvRow[] {
  const { query } = splitUrlParts(url)
  if (!query) return []

  const rows: KvRow[] = []
  for (const segment of query.split('&')) {
    if (segment === '') continue
    const eqIdx = segment.indexOf('=')
    const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment
    const rawVal = eqIdx >= 0 ? segment.slice(eqIdx + 1) : ''
    rows.push(
      createKvRow(
        safeDecodeQueryComponent(rawKey),
        safeDecodeQueryComponent(rawVal),
        true,
      ),
    )
  }
  return rows
}

/**
 * Pure Query Params -> URL serializer preserving original scheme/host/path/hash
 * and `${vars.*}` / `{{...}}` placeholders, encoding only enabled rows with non-empty keys.
 */
export function applyQueryParamsToUrl(url: string, rows: KvRow[]): string {
  const { base, hash } = splitUrlParts(url)
  const pairs: string[] = []
  for (const row of rows) {
    if (!row.enabled) continue
    const trimmedKey = row.key.trim()
    if (!trimmedKey) continue
    const encodedKey = encodeQueryPartPreservingTemplates(trimmedKey)
    const encodedVal = encodeQueryPartPreservingTemplates(row.value)
    pairs.push(`${encodedKey}=${encodedVal}`)
  }
  if (pairs.length === 0) {
    return `${base}${hash}`
  }
  return `${base}?${pairs.join('&')}${hash}`
}

export function createDefaultExampleStub(protocol: ProtocolKind, index = 0): ExampleStub {
  const isDefault = index === 0
  const base: ExampleStub = {
    name: isDefault ? 'Default' : `Stub ${index + 1}`,
    match_headers: {},
    match_query: {},
    match_body: {},
    match_mode: 'all',
    match_path_params: {},
    pre_steps: [],
    status_code: 200,
    response_headers: { 'content-type': 'application/json' },
    response_body: JSON.stringify({ code: 0, message: 'ok' }, null, 2),
    response_format: 'json',
    response_delay: 0,
    delay_strategy: 'fixed',
    delay_min: 0,
    delay_max: 0,
    asset_delivery: 'inline',
    is_recorded: false,
    sort_order: index + 1,
    is_default: isDefault,
    sse_events: null,
    ws_rules: null,
  }

  switch (protocol) {
    case 'graphql':
      base.response_body = JSON.stringify({ data: {} }, null, 2)
      return base
    case 'sse':
      base.response_headers = { 'content-type': 'text/event-stream' }
      base.response_body = ''
      base.response_format = 'text'
      base.sse_events = [
        {
          event: 'message',
          id: '1',
          delay_ms: 100,
          data: '{"ok":true}',
        },
      ]
      return base
    case 'websocket':
      base.status_code = 101
      base.response_headers = {}
      base.response_body = ''
      base.response_format = 'text'
      base.ws_rules = {
        on_connect: [{ frame_type: 'text', payload: '{"event":"connected"}' }],
        on_message: [],
        interval_push: null,
      }
      return base
    case 'grpc':
      base.response_headers = { 'content-type': 'application/grpc' }
      base.response_body = JSON.stringify({ message: 'ok' }, null, 2)
      return base
    case 'http':
    default:
      return base
  }
}

export function createDefaultApiSpec(protocol: ProtocolKind, directoryPath = ''): ApiSpec {
  const normalizedDir = directoryPath.trim().replace(/^\/+|\/+$/g, '')
  const base: ApiSpec = {
    protocol,
    directory_path: normalizedDir,
    method: defaultMethodForProtocol(protocol),
    path: '/api/new-endpoint',
    match_type: 'exact',
    priority: 10,
    name: 'New HTTP Request',
    description: '',
    sort_order: 0,
    pre_steps: [],
    post_steps: [],
    grpc: null,
    assertions: [createDefaultAssertion()],
    examples: [createDefaultExampleStub(protocol, 0)],
  }

  switch (protocol) {
    case 'graphql':
      base.method = 'POST'
      base.path = '/graphql'
      base.name = 'New GraphQL Query'
      return base
    case 'sse':
      base.method = 'GET'
      base.path = '/events/stream'
      base.name = 'New SSE Stream'
      base.assertions = []
      return base
    case 'websocket':
      base.method = 'GET'
      base.path = '/ws/channel'
      base.name = 'New WebSocket Channel'
      base.assertions = []
      return base
    case 'grpc':
      base.method = 'POST'
      base.path = '/demo.Service/UnaryCall'
      base.name = 'New gRPC Method'
      base.grpc = {
        proto_asset_key: '',
        service: 'demo.Service',
        method_name: 'UnaryCall',
        call_type: 'unary',
        use_reflection: false,
      }
      base.assertions = []
      return base
    case 'http':
    default:
      return base
  }
}

export function createDefaultScenarioStep(kind: ScenarioStepKind): ScenarioStepSpec {
  const id = `step-${kind}-${stepIdSeq++}`
  switch (kind) {
    case 'api_call':
      return {
        id,
        kind,
        api_key: '',
        operation_key: null,
        override_body: null,
        var_name: null,
        value: null,
        delay_ms: null,
        extract: [],
        assertions: [],
      }
    case 'bank_op':
      return {
        id,
        kind,
        api_key: null,
        operation_key: '',
        override_body: null,
        var_name: null,
        value: null,
        delay_ms: null,
        extract: [],
        assertions: [],
      }
    case 'set_var':
      return {
        id,
        kind,
        api_key: null,
        operation_key: null,
        override_body: null,
        var_name: 'var_name',
        value: '',
        delay_ms: null,
        extract: [],
        assertions: [],
      }
    case 'delay':
      return {
        id,
        kind,
        api_key: null,
        operation_key: null,
        override_body: null,
        var_name: null,
        value: null,
        delay_ms: 200,
        extract: [],
        assertions: [],
      }
  }
}

export function createDefaultAssertion(): AssertionSpec {
  return {
    target: 'status',
    operator: 'equalTo',
    expected: 200,
  }
}

export function cloneValue<T>(v: T): T {
  if (v === undefined || v === null || typeof v !== 'object') {
    return v
  }
  return JSON.parse(JSON.stringify(v)) as T
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item))
  }
  const obj = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key]
    if (val !== undefined) {
      sorted[key] = canonicalizeValue(val)
    }
  }
  return sorted
}

export function isApiSpecEqual(
  a: ApiSpec | null | undefined,
  b: ApiSpec | null | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return JSON.stringify(canonicalizeValue(a)) === JSON.stringify(canonicalizeValue(b))
}

export function summarizeImportReport(report: ImportReport): ImportReportSummary {
  const skippedScripts = report.skipped_scripts ?? []
  const diagnostics = report.diagnostics ?? []
  const skippedScriptsByApi: Record<string, SkippedScriptReport[]> = {}
  for (const item of skippedScripts) {
    const bucket = skippedScriptsByApi[item.api_name] ?? []
    bucket.push(item)
    skippedScriptsByApi[item.api_name] = bucket
  }

  let warningCount = 0
  let infoCount = 0
  for (const diag of diagnostics) {
    if (diag.severity === 'warning') {
      warningCount += 1
    } else {
      infoCount += 1
    }
  }

  const skippedScriptsCount = Math.max(report.stats?.skipped_scripts ?? 0, skippedScripts.length)

  return {
    format: report.format,
    totalApis: report.stats?.apis ?? report.project.apis.length,
    totalExamples:
      report.stats?.examples ??
      report.project.apis.reduce((acc, api) => acc + api.examples.length, 0),
    totalDirectories: report.stats?.directories ?? report.project.directories.length,
    totalEnvironments: report.stats?.environments ?? report.project.environments.length,
    totalAssets: report.stats?.assets ?? report.project.assets_manifest.length,
    skippedItemsCount: report.stats?.skipped_items ?? 0,
    skippedScriptsCount,
    warningCount,
    infoCount,
    hasSkippedScripts: skippedScriptsCount > 0,
    hasWarnings: warningCount > 0,
    skippedScriptsByApi,
    skippedScripts,
    diagnostics,
  }
}

export function isValidMockPort(port: number): boolean {
  return Number.isInteger(port) && (port === 0 || (port >= 1024 && port <= 65535))
}

const COMPACT_SCHEMA_KEYWORDS = new Set<string>([
  'any',
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
  'null',
])

export interface InferCompactSchemaOptions {
  maxDepth?: number
  preserveCompactKeywords?: boolean
}

function inferCompactSchemaAt(
  sample: JsonValue,
  depth: number,
  maxDepth: number,
  preserveCompactKeywords: boolean,
): JsonValue {
  if (depth >= maxDepth) {
    return 'any'
  }
  if (sample === null) {
    return 'null'
  }
  if (typeof sample === 'boolean') {
    return 'boolean'
  }
  if (typeof sample === 'number') {
    return 'number'
  }
  if (typeof sample === 'string') {
    if (preserveCompactKeywords) {
      const normalized = sample.trim().toLowerCase()
      if (COMPACT_SCHEMA_KEYWORDS.has(normalized)) {
        return normalized
      }
    }
    return 'string'
  }
  if (Array.isArray(sample)) {
    if (sample.length === 0) {
      return []
    }
    const firstSchema = inferCompactSchemaAt(
      sample[0],
      depth + 1,
      maxDepth,
      preserveCompactKeywords,
    )
    const firstCanonical = JSON.stringify(canonicalizeValue(firstSchema))
    const allSame = sample.slice(1).every((item) => {
      const itemSchema = inferCompactSchemaAt(item, depth + 1, maxDepth, preserveCompactKeywords)
      return JSON.stringify(canonicalizeValue(itemSchema)) === firstCanonical
    })
    if (allSame) {
      return [firstSchema]
    }
    const allObjects = sample.every(
      (item) => item !== null && typeof item === 'object' && !Array.isArray(item),
    )
    return allObjects ? ['object'] : ['any']
  }

  const out: { [key: string]: JsonValue } = {}
  for (const [key, val] of Object.entries(sample)) {
    out[key] = inferCompactSchemaAt(val, depth + 1, maxDepth, preserveCompactKeywords)
  }
  return out
}

/**
 * Infers a `simmock-matcher::schema_diff` compact schema from a concrete JSON sample
 * (1:1 aligned with Rust `sample_to_schema_at`).
 */
export function inferCompactSchema(
  sample: JsonValue,
  options?: InferCompactSchemaOptions,
): JsonValue {
  const maxDepth = options?.maxDepth ?? 32
  const preserveCompactKeywords = options?.preserveCompactKeywords ?? false
  return inferCompactSchemaAt(sample, 0, maxDepth, preserveCompactKeywords)
}

export function protocolDisplayBadge(
  protocol: ProtocolKind,
  method?: string,
): ProtocolBadgeMeta {
  switch (protocol) {
    case 'graphql':
      return { label: 'GQL', tone: 'graphql', protocol }
    case 'sse':
      return { label: 'SSE', tone: 'sse', protocol }
    case 'websocket':
      return { label: 'WS', tone: 'websocket', protocol }
    case 'grpc':
      return { label: 'gRPC', tone: 'grpc', protocol }
    case 'http':
    default: {
      const upper = (method ?? 'GET').trim().toUpperCase() || 'GET'
      switch (upper) {
        case 'GET':
          return { label: 'GET', tone: 'get', protocol: 'http' }
        case 'POST':
          return { label: 'POST', tone: 'post', protocol: 'http' }
        case 'PUT':
          return { label: 'PUT', tone: 'put', protocol: 'http' }
        case 'PATCH':
          return { label: 'PATCH', tone: 'patch', protocol: 'http' }
        case 'DELETE':
          return { label: 'DEL', tone: 'delete', protocol: 'http' }
        case 'HEAD':
          return { label: 'HEAD', tone: 'head', protocol: 'http' }
        case 'OPTIONS':
          return { label: 'OPT', tone: 'options', protocol: 'http' }
        default:
          return { label: upper, tone: 'neutral', protocol: 'http' }
      }
    }
  }
}

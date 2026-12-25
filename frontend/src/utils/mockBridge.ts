import type { TabDebugState } from '../stores/debug.ts'
import type {
  ApiSpec,
  ExampleStub,
  JsonValue,
  MatchOperator,
  MatchType,
  ProtocolKind,
  SseEventSpec,
  RequestBodyMode,
  WsFrameSpec,
  WsFrameType,
  WsRulesSpec,
} from '../types/host.ts'
import {
  applyQueryParamsToUrl,
  cloneValue,
  computeApiKey,
  createDefaultApiSpec,
  createDefaultExampleStub,
  createKvRow,
  defaultMethodForProtocol,
  parseQueryParamsFromUrl,
  type KvRow,
} from './apiDraft.ts'
import type { TrafficRecordItem } from './loadDraft.ts'
import { defaultPathForProtocol, extractUrlPath } from './requestDraft.ts'

const HOP_BY_HOP_HEADER_NAMES = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'host',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
])

const VALID_MATCH_OPERATORS = new Set<MatchOperator>([
  'equalTo',
  'notEqual',
  'contains',
  'notContains',
  'matches',
  'exists',
  'absent',
])

export interface PathValidationResult {
  valid: boolean
  normalized: string
  reason?: 'empty' | 'invalid'
}

export interface ResponseSaveSnapshot {
  hasResponse: boolean
  protocol: ProtocolKind
  statusCode: number
  headers: Record<string, string>
  rawBody: string
  parsedJson: JsonValue | null
  canTemplatize: boolean
  sseEvents: SseEventSpec[] | null
  wsRules: WsRulesSpec | null
}

export interface StubBuildFromResponseParams {
  protocol: ProtocolKind
  name: string
  existingCount: number
  isDefault: boolean
  snapshot: ResponseSaveSnapshot
  overrideBody?: string
  templatized?: boolean
}

export interface NewMockApiFromResponseParams {
  protocol: ProtocolKind
  name: string
  method: string
  path: string
  matchType: MatchType
  directoryPath: string
  stub: ExampleStub
  grpcService?: string
  grpcMethod?: string
}

export interface MockToDebugHydration {
  title: string
  protocol: ProtocolKind
  method: string
  url: string
  params: KvRow[]
  headers: KvRow[]
  bodyMode: RequestBodyMode
  bodyText: string
  graphqlQuery: string
  graphqlVariables: string
  graphqlOperationName: string
  grpcService: string
  grpcMethod: string
  grpcCallType: 'unary' | 'server_streaming' | 'client_streaming' | 'bidi_streaming'
  grpcMessageJson: string
  grpcMetadata: KvRow[]
  wsSendText: string
  wsFrameType: WsFrameType
}

const POSTMAN_HEADER_RE = /postman/i
const SIMMOCK_USER_AGENT = 'SimMock'

/**
 * Removes hop-by-hop headers (case-insensitively) so recorded responses do not replay framing headers.
 */
export function filterHopByHopHeaders(
  headers: Record<string, string> | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  for (const [key, value] of Object.entries(headers)) {
    const cleanKey = key.trim()
    if (!cleanKey) continue
    if (HOP_BY_HOP_HEADER_NAMES.has(cleanKey.toLowerCase())) continue
    out[cleanKey] = value
  }
  return out
}

/**
 * Filters hop-by-hop and Postman-specific headers from captured traffic, normalizing
 * PostmanRuntime `User-Agent` values to `SimMock`.
 */
export function sanitizeTrafficRequestHeaders(
  headers: Record<string, string> | null | undefined,
): Record<string, string> {
  const filtered = filterHopByHopHeaders(headers)
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(filtered)) {
    if (POSTMAN_HEADER_RE.test(key)) continue
    if (key.toLowerCase() === 'user-agent' && POSTMAN_HEADER_RE.test(value)) {
      out[key] = SIMMOCK_USER_AGENT
    } else {
      out[key] = value
    }
  }
  return out
}

function tryParseJsonText(raw: string): JsonValue | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as JsonValue
  } catch {
    return null
  }
}

/**
 * Validates and normalizes a Mock route path (strips query/hash fragments).
 */
export function validateMockRoutePath(rawPath: string): PathValidationResult {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return { valid: false, normalized: '', reason: 'empty' }
  }
  const withoutFragment = trimmed.split('#')[0] ?? ''
  const withoutQuery = (withoutFragment.split('?')[0] ?? '').trim()
  if (!withoutQuery || !withoutQuery.startsWith('/') || /[\s\u0000-\u001f]/.test(withoutQuery)) {
    return { valid: false, normalized: trimmed, reason: 'invalid' }
  }
  return { valid: true, normalized: withoutQuery }
}

function normalizeWsFrameType(rawType: string): WsFrameType {
  return rawType.toLowerCase() === 'binary' ? 'binary' : 'text'
}

/**
 * Extracts a protocol-normalized response snapshot from an active debug tab state.
 */
export function extractResponseSnapshot(state: TabDebugState): ResponseSaveSnapshot {
  const protocol = state.protocol

  if (protocol === 'http' && state.httpResult) {
    const rawBody = state.httpResult.body_text ?? ''
    const parsedJson =
      state.httpResult.body_json !== null && state.httpResult.body_json !== undefined
        ? cloneValue(state.httpResult.body_json)
        : tryParseJsonText(rawBody)
    return {
      hasResponse: true,
      protocol,
      statusCode: state.httpResult.status,
      headers: filterHopByHopHeaders(state.httpResult.headers),
      rawBody,
      parsedJson,
      canTemplatize: parsedJson !== null,
      sseEvents: null,
      wsRules: null,
    }
  }

  if (protocol === 'graphql' && state.graphqlResult) {
    const rawBody = state.graphqlResult.raw_body ?? ''
    const parsedJson = tryParseJsonText(rawBody)
    return {
      hasResponse: true,
      protocol,
      statusCode: state.graphqlResult.status,
      headers: filterHopByHopHeaders(state.graphqlResult.headers),
      rawBody,
      parsedJson,
      canTemplatize: parsedJson !== null,
      sseEvents: null,
      wsRules: null,
    }
  }

  if (protocol === 'grpc' && state.grpcResult) {
    const msgs = state.grpcResult.response_messages ?? []
    const payloadValue: JsonValue =
      msgs.length === 1 ? msgs[0] : msgs.length > 1 ? msgs : {}
    const rawBody = JSON.stringify(payloadValue, null, 2)
    const status =
      Number.isFinite(state.grpcResult.http_status) &&
      state.grpcResult.http_status >= 100 &&
      state.grpcResult.http_status <= 599
        ? Math.trunc(state.grpcResult.http_status)
        : 200
    return {
      hasResponse: true,
      protocol,
      statusCode: status,
      headers: filterHopByHopHeaders(state.grpcResult.response_headers),
      rawBody,
      parsedJson: cloneValue(payloadValue),
      canTemplatize: true,
      sseEvents: null,
      wsRules: null,
    }
  }

  if (protocol === 'sse' && (state.sseResult || state.sseEvents.length > 0)) {
    const sourceEvents =
      state.sseEvents.length > 0 ? state.sseEvents : state.sseResult?.events ?? []
    const sseEvents: SseEventSpec[] = sourceEvents.slice(0, 100).map((ev) => ({
      event: ev.event?.trim() || 'message',
      id: ev.id ?? null,
      delay_ms: 100,
      data: ev.data,
    }))
    return {
      hasResponse: true,
      protocol,
      statusCode: state.sseResult?.status ?? 200,
      headers: filterHopByHopHeaders(state.sseResult?.headers),
      rawBody: '',
      parsedJson: null,
      canTemplatize: false,
      sseEvents,
      wsRules: null,
    }
  }

  if (protocol === 'websocket' && (state.wsResult || state.wsFrames.length > 0)) {
    const sourceFrames =
      state.wsFrames.length > 0 ? state.wsFrames : state.wsResult?.received_frames ?? []
    const mappedFrames: WsFrameSpec[] = sourceFrames.slice(0, 20).map((frame) => ({
      frame_type: normalizeWsFrameType(frame.frame_type),
      payload: frame.payload,
    }))
    const sentText = state.wsSendText.trim()
    const wsRules: WsRulesSpec =
      sentText && mappedFrames.length > 0
        ? {
            on_connect: [],
            on_message: [
              {
                match_operator: 'contains',
                match_value: sentText,
                reply_delay_ms: 0,
                replies: mappedFrames,
              },
            ],
            interval_push: null,
          }
        : {
            on_connect: mappedFrames,
            on_message: [],
            interval_push: null,
          }
    return {
      hasResponse: true,
      protocol,
      statusCode: state.wsResult?.status_code ?? 101,
      headers: filterHopByHopHeaders(state.wsResult?.response_headers),
      rawBody: '',
      parsedJson: null,
      canTemplatize: false,
      sseEvents: null,
      wsRules,
    }
  }

  return {
    hasResponse: false,
    protocol,
    statusCode: protocol === 'websocket' ? 101 : 200,
    headers: {},
    rawBody: protocol === 'http' || protocol === 'graphql' || protocol === 'grpc' ? '{}' : '',
    parsedJson: null,
    canTemplatize: false,
    sseEvents: null,
    wsRules: null,
  }
}

/**
 * Finds an existing Mock route matching protocol + normalized path (+ method for HTTP/SSE).
 */
export function findMatchingMockRoute(
  apis: ApiSpec[],
  protocol: ProtocolKind,
  method: string,
  rawPath: string,
): ApiSpec | null {
  const pathCheck = validateMockRoutePath(rawPath)
  const targetPath = pathCheck.valid ? pathCheck.normalized : rawPath.trim()
  if (!targetPath) return null

  const normalizedMethod = (method || defaultMethodForProtocol(protocol)).toUpperCase()
  const methodAware = protocol === 'http' || protocol === 'sse'

  return (
    apis.find((api) => {
      if (api.protocol !== protocol) return false
      if (api.path.trim() !== targetPath) return false
      if (!methodAware) return true
      return (api.method || defaultMethodForProtocol(api.protocol)).toUpperCase() === normalizedMethod
    }) ?? null
  )
}

/**
 * Appends an incrementing numeric suffix when baseName already exists in existingNames.
 */
export function buildUniqueStubName(baseName: string, existingNames: Iterable<string>): string {
  const trimmed = baseName.trim() || 'Recorded Stub'
  const taken = new Set<string>()
  for (const name of existingNames) {
    taken.add(name)
  }
  if (!taken.has(trimmed)) return trimmed
  for (let idx = 2; idx <= 9999; idx += 1) {
    const candidate = `${trimmed} ${idx}`
    if (!taken.has(candidate)) return candidate
  }
  return `${trimmed} ${Date.now()}`
}

/**
 * Builds an ExampleStub ready to be appended to a Mock route.
 */
export function buildStubFromResponseSave(params: StubBuildFromResponseParams): ExampleStub {
  const stub = createDefaultExampleStub(params.protocol, params.existingCount)
  stub.name = params.name.trim() || stub.name
  stub.status_code = params.snapshot.statusCode
  stub.response_headers = { ...params.snapshot.headers }
  stub.is_default = params.isDefault
  stub.is_recorded = true
  stub.sort_order = params.existingCount + 1

  if (params.protocol === 'sse' && params.snapshot.sseEvents) {
    stub.sse_events = cloneValue(params.snapshot.sseEvents)
    stub.response_body = ''
    stub.response_format = 'text'
  } else if (params.protocol === 'websocket' && params.snapshot.wsRules) {
    stub.ws_rules = cloneValue(params.snapshot.wsRules)
    stub.response_body = ''
    stub.response_format = 'text'
  } else {
    const finalBody =
      params.overrideBody !== undefined ? params.overrideBody : params.snapshot.rawBody
    stub.response_body = finalBody
    const isJson =
      Boolean(params.templatized) ||
      params.snapshot.canTemplatize ||
      tryParseJsonText(finalBody) !== null
    stub.response_format = isJson ? 'json' : 'text'
  }

  return stub
}

/**
 * Builds a brand-new ApiSpec route containing the newly saved stub as default.
 */
export function buildNewMockApiForResponseSave(params: NewMockApiFromResponseParams): ApiSpec {
  const api = createDefaultApiSpec(params.protocol, params.directoryPath)
  const pathCheck = validateMockRoutePath(params.path)
  const cleanPath = pathCheck.valid ? pathCheck.normalized : defaultPathForProtocol(params.protocol)
  const cleanMethod = (params.method || defaultMethodForProtocol(params.protocol)).toUpperCase()

  api.name = params.name.trim() || cleanPath
  api.method = params.protocol === 'http' || params.protocol === 'sse'
    ? cleanMethod
    : defaultMethodForProtocol(params.protocol)
  api.path = cleanPath
  api.match_type = params.matchType

  if (params.protocol === 'grpc') {
    const segs = cleanPath.split('/').filter(Boolean)
    const fallbackService =
      segs.length >= 2 ? segs.slice(0, -1).join('.') : segs[0] || 'demo.Service'
    const fallbackMethod = segs.length >= 2 ? segs[segs.length - 1] : 'UnaryCall'
    api.grpc = {
      proto_asset_key: '',
      service: params.grpcService?.trim() || fallbackService,
      method_name: params.grpcMethod?.trim() || fallbackMethod,
      call_type: 'unary',
      use_reflection: false,
    }
  }

  const primaryStub = cloneValue(params.stub)
  primaryStub.is_default = true
  primaryStub.sort_order = 1
  api.examples = [primaryStub]
  return api
}

function extractMatchRuleSample(spec: JsonValue): JsonValue | undefined {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    return spec
  }
  const obj = spec as Record<string, JsonValue>
  if (typeof obj.operator === 'string' && VALID_MATCH_OPERATORS.has(obj.operator as MatchOperator)) {
    const op = obj.operator as MatchOperator
    if (op === 'absent' || op === 'notEqual' || op === 'notContains') {
      return undefined
    }
    if (op === 'exists') {
      return 'sample'
    }
    const rawExpected = obj.expected !== undefined ? obj.expected : obj.value
    return rawExpected === undefined || rawExpected === '' ? 'sample' : rawExpected
  }
  const entries = Object.entries(obj)
  if (entries.length === 1 && VALID_MATCH_OPERATORS.has(entries[0][0] as MatchOperator)) {
    const op = entries[0][0] as MatchOperator
    if (op === 'absent' || op === 'notEqual' || op === 'notContains') {
      return undefined
    }
    if (op === 'exists') {
      return 'sample'
    }
    const val = entries[0][1]
    return val === undefined || val === '' ? 'sample' : val
  }
  return spec
}

function setNestedJsonPathValue(
  root: Record<string, JsonValue>,
  rawPath: string,
  value: JsonValue,
): void {
  const cleaned = rawPath.trim().replace(/^\$\.?/, '').replace(/\[(\d+)\]/g, '.$1')
  const parts = cleaned.split('.').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return

  let cursor: Record<string, JsonValue> = root
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i]
    const existing = cursor[seg]
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      const next: Record<string, JsonValue> = {}
      cursor[seg] = next
      cursor = next
    } else {
      cursor = existing as Record<string, JsonValue>
    }
  }
  cursor[parts[parts.length - 1]] = value
}

function formatScalarToString(value: JsonValue): string {
  if (typeof value === 'string') return value
  if (value === null) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

function buildLocalEndpointForApi(protocol: ProtocolKind, routePath: string, mockPort: number): string {
  const port = Number.isFinite(mockPort) && mockPort > 0 ? Math.trunc(mockPort) : 9000
  const normalizedPath = routePath.startsWith('/') ? routePath : `/${routePath}`
  if (protocol === 'websocket') {
    return `ws://127.0.0.1:${port}${normalizedPath}`
  }
  if (protocol === 'grpc') {
    return `http://127.0.0.1:${port}`
  }
  return `http://127.0.0.1:${port}${normalizedPath}`
}

/**
 * Hydrates an API Caller debug request state targeting the local Mock route & optional stub match rules.
 */
export function buildDebugRequestFromMockRoute(
  api: ApiSpec,
  mockPort: number,
  stub?: ExampleStub | null,
): MockToDebugHydration {
  const protocol = api.protocol
  const targetStub =
    stub ?? api.examples.find((ex) => ex.is_default) ?? api.examples[0] ?? null
  const baseUrl = buildLocalEndpointForApi(
    protocol,
    api.path || defaultPathForProtocol(protocol),
    mockPort,
  )

  const params: KvRow[] = []
  const headers: KvRow[] = []

  if (targetStub) {
    for (const [key, spec] of Object.entries(targetStub.match_query ?? {})) {
      const sample = extractMatchRuleSample(spec)
      if (sample === undefined) continue
      params.push(createKvRow(key, formatScalarToString(sample), true))
    }
    for (const [key, spec] of Object.entries(targetStub.match_headers ?? {})) {
      const sample = extractMatchRuleSample(spec)
      if (sample === undefined) continue
      headers.push(createKvRow(key, formatScalarToString(sample), true))
    }
  }

  let bodyMode: RequestBodyMode = 'none'
  let bodyText = ''
  if (targetStub && Object.keys(targetStub.match_body ?? {}).length > 0) {
    const sampleObj: Record<string, JsonValue> = {}
    for (const [jsonPath, spec] of Object.entries(targetStub.match_body)) {
      const sample = extractMatchRuleSample(spec)
      if (sample === undefined) continue
      setNestedJsonPathValue(sampleObj, jsonPath, sample)
    }
    if (Object.keys(sampleObj).length > 0) {
      bodyMode = 'json'
      bodyText = JSON.stringify(sampleObj, null, 2)
    }
  }

  const effectiveUrl =
    protocol !== 'grpc' && params.length > 0 ? applyQueryParamsToUrl(baseUrl, params) : baseUrl

  const grpcService = api.grpc?.service ?? ''
  const grpcMethod = api.grpc?.method_name ?? ''
  const grpcCallType = api.grpc?.call_type ?? 'unary'

  let wsSendText = ''
  let wsFrameType: WsFrameType = 'text'
  if (protocol === 'websocket' && targetStub?.ws_rules?.on_message?.length) {
    const firstRule = targetStub.ws_rules.on_message[0]
    wsSendText = firstRule.match_value || ''
    wsFrameType = firstRule.replies[0]?.frame_type ?? 'text'
  }

  return {
    title: `Mock: ${api.name.trim() || api.path}`,
    protocol,
    method: (api.method || defaultMethodForProtocol(protocol)).toUpperCase(),
    url: effectiveUrl,
    params,
    headers,
    bodyMode,
    bodyText,
    graphqlQuery: protocol === 'graphql' ? 'query {\n  \n}' : '',
    graphqlVariables: bodyText || '{}',
    graphqlOperationName: '',
    grpcService,
    grpcMethod,
    grpcCallType,
    grpcMessageJson: bodyText || '{}',
    grpcMetadata: [],
    wsSendText,
    wsFrameType,
  }
}

function normalizeTrafficProtocol(rawProtocol: string): ProtocolKind {
  const lower = rawProtocol.trim().toLowerCase()
  if (lower === 'graphql' || lower === 'sse' || lower === 'websocket' || lower === 'grpc') {
    return lower
  }
  return 'http'
}

/**
 * Maps a captured Mock traffic record into a replayable API Caller request configuration.
 */
export function buildDebugRequestFromTrafficItem(
  item: TrafficRecordItem,
  mockPort: number,
): MockToDebugHydration {
  const protocol = normalizeTrafficProtocol(item.protocol)
  const port = Number.isFinite(mockPort) && mockPort > 0 ? Math.trunc(mockPort) : item.port || 9000
  const rawPath = item.path.trim() || defaultPathForProtocol(protocol)

  let fullUrl: string
  if (/^[a-z]+:\/\//i.test(rawPath)) {
    fullUrl = rawPath
  } else {
    fullUrl = buildLocalEndpointForApi(protocol, rawPath, port)
  }

  const params = protocol === 'grpc' ? [] : parseQueryParamsFromUrl(fullUrl)
  const cleanHeaders = sanitizeTrafficRequestHeaders(item.request_headers)
  const headers: KvRow[] = Object.entries(cleanHeaders).map(([k, v]) => createKvRow(k, v, true))

  const reqPreview = item.request_preview ?? ''
  const parsedBody = tryParseJsonText(reqPreview)
  const bodyMode: 'none' | 'json' | 'raw' =
    reqPreview.trim().length === 0 ? 'none' : parsedBody !== null ? 'json' : 'raw'

  const pathOnly = extractUrlPath(rawPath) || rawPath
  const segs = pathOnly.split('/').filter(Boolean)

  return {
    title: `${(item.method || defaultMethodForProtocol(protocol)).toUpperCase()} ${pathOnly}`,
    protocol,
    method: (item.method || defaultMethodForProtocol(protocol)).toUpperCase(),
    url: fullUrl,
    params,
    headers,
    bodyMode,
    bodyText: reqPreview,
    graphqlQuery: protocol === 'graphql' ? reqPreview || 'query {\n  \n}' : '',
    graphqlVariables: '{}',
    graphqlOperationName: '',
    grpcService: protocol === 'grpc' && segs.length >= 2 ? segs.slice(0, -1).join('.') : '',
    grpcMethod: protocol === 'grpc' && segs.length >= 2 ? segs[segs.length - 1] : '',
    grpcCallType: 'unary',
    grpcMessageJson: protocol === 'grpc' ? reqPreview || '{}' : '{}',
    grpcMetadata: [],
    wsSendText: protocol === 'websocket' ? reqPreview : '',
    wsFrameType: 'text',
  }
}

export { computeApiKey }

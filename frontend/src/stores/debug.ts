import { markRaw, ref } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  ApiSpec,
  AssertionSpec,
  CaptureEntryDetail,
  DebugGraphQlResult,
  DebugGrpcResult,
  DebugHistoryRecord,
  DebugHttpResult,
  DebugWsConnectResponse,
  DesktopHostError,
  ExampleStub,
  GrpcCallType,
  JsonValue,
  MultipartFieldSpec,
  ProtoInspectResult,
  ProtocolKind,
  RequestAuthSpec,
  RequestBodyMode,
  RequestExtractRuleSpec,
  RequestSettingsSpec,
  SavedRequestSpec,
  SchemaDiffResult,
  SseReceivedEvent,
  SseStreamResult,
  TemplatizeResult,
  WsConnectionStatus,
  WsFrameMessage,
  WsFrameType,
  WsSessionResult,
} from '../types/host.ts'
import {
  applyQueryParamsToUrl,
  cloneValue,
  createKvRow,
  defaultMethodForProtocol,
  parseQueryParamsFromUrl,
  type KvRow,
} from '../utils/apiDraft.ts'
import { parseHostError } from '../utils/hostError.ts'
import type { TrafficRecordItem } from '../utils/loadDraft.ts'
import {
  buildDebugRequestFromMockRoute,
  buildDebugRequestFromTrafficItem,
  type MockToDebugHydration,
} from '../utils/mockBridge.ts'
import {
  createDefaultAuthSpec,
  createDefaultSettingsSpec,
  normalizeBodyMode,
} from '../utils/httpDebugHelpers.ts'
import {
  inferBodyModeFromContentType,
  isMaskedSecretPlaceholder,
  parseHistorySnapshot,
} from '../utils/historyHelpers.ts'
import { buildDebugRequestFromCaptureDetail } from '../utils/captureHelpers.ts'

export const MAX_STREAM_ITEMS = 500
export const MAX_CONSOLE_ITEMS = 200

export interface OutboundConsoleEntry {
  id: string
  tabId: string
  timestamp: string
  method: string
  url: string
  status: number | null
  latencyMs: number | null
  sizeBytes: number | null
  requestHeaders: Record<string, string>
  responseHeaders: Record<string, string>
  bodyPreview: string
  decompressedFrom: string | null
  redirectCount: number
  errorMessage: string | null
}

export type DebugBodyMode = RequestBodyMode

export type DebugResponseTab =
  | 'body'
  | 'headers'
  | 'cookies'
  | 'assertions'
  | 'stream'
  | 'timing'
  | 'schema_diff'
  | 'schema'
  | 'code_snippet'

export type WsStreamDirection = 'in' | 'out' | 'system'
export type WsSystemEventKind = 'connected' | 'disconnected' | 'abnormal_close' | 'error'

export interface WsStreamEntry {
  seq: number
  ts: number
  dir: WsStreamDirection
  frame_type: string
  payload: string
  systemKind?: WsSystemEventKind
  closeCode?: number | null
  closeReason?: string | null
}

export interface SseStreamEntry {
  seq: number
  ts: number
  event: string
  id: string | null
  data: string
}

export interface EditableDebugFields {
  url: string
  method: string
  protocol: ProtocolKind
  params: KvRow[]
  pathParams: KvRow[]
  headers: KvRow[]
  disabledAutoHeaders: string[]
  bodyMode: DebugBodyMode
  bodyText: string
  multipartFields: MultipartFieldSpec[]
  binaryFilePath: string
  auth: RequestAuthSpec
  extractRules: RequestExtractRuleSpec[]
  settings: RequestSettingsSpec
  graphqlQuery: string
  graphqlVariables: string
  graphqlOperationName: string
  grpcService: string
  grpcMethod: string
  grpcCallType: GrpcCallType
  grpcMessageJson: string
  grpcMetadata: KvRow[]
  wsSendText: string
  wsFrameType: WsFrameType
}

export function extractEditableDebugFields(state: TabDebugState): EditableDebugFields {
  return {
    url: state.url,
    method: state.method,
    protocol: state.protocol,
    params: cloneValue(state.params),
    pathParams: cloneValue(state.pathParams),
    headers: cloneValue(state.headers),
    disabledAutoHeaders: [...state.disabledAutoHeaders],
    bodyMode: state.bodyMode,
    bodyText: state.bodyText,
    multipartFields: cloneValue(state.multipartFields),
    binaryFilePath: state.binaryFilePath,
    auth: cloneValue(state.auth),
    extractRules: cloneValue(state.extractRules),
    settings: cloneValue(state.settings),
    graphqlQuery: state.graphqlQuery,
    graphqlVariables: state.graphqlVariables,
    graphqlOperationName: state.graphqlOperationName,
    grpcService: state.grpcService,
    grpcMethod: state.grpcMethod,
    grpcCallType: state.grpcCallType,
    grpcMessageJson: state.grpcMessageJson,
    grpcMetadata: cloneValue(state.grpcMetadata),
    wsSendText: state.wsSendText,
    wsFrameType: state.wsFrameType,
  }
}

export function applyEditableDebugFields(
  state: TabDebugState,
  fields: EditableDebugFields,
): void {
  state.url = fields.url
  state.method = fields.method
  state.protocol = fields.protocol
  state.params = cloneValue(fields.params)
  state.pathParams = cloneValue(fields.pathParams)
  state.headers = cloneValue(fields.headers)
  state.disabledAutoHeaders = [...fields.disabledAutoHeaders]
  state.bodyMode = fields.bodyMode
  state.bodyText = fields.bodyText
  state.multipartFields = cloneValue(fields.multipartFields)
  state.binaryFilePath = fields.binaryFilePath
  state.auth = cloneValue(fields.auth)
  state.extractRules = cloneValue(fields.extractRules)
  state.settings = cloneValue(fields.settings)
  state.graphqlQuery = fields.graphqlQuery
  state.graphqlVariables = fields.graphqlVariables
  state.graphqlOperationName = fields.graphqlOperationName
  state.grpcService = fields.grpcService
  state.grpcMethod = fields.grpcMethod
  state.grpcCallType = fields.grpcCallType
  state.grpcMessageJson = fields.grpcMessageJson
  state.grpcMetadata = cloneValue(fields.grpcMetadata)
  state.wsSendText = fields.wsSendText
  state.wsFrameType = fields.wsFrameType
}

export interface TabDebugState {
  // Request editing state
  url: string
  method: string
  protocol: ProtocolKind
  params: KvRow[]
  pathParams: KvRow[]
  headers: KvRow[]
  disabledAutoHeaders: string[]
  bodyMode: DebugBodyMode
  bodyText: string
  multipartFields: MultipartFieldSpec[]
  binaryFilePath: string
  auth: RequestAuthSpec
  extractRules: RequestExtractRuleSpec[]
  settings: RequestSettingsSpec
  graphqlQuery: string
  graphqlVariables: string
  graphqlOperationName: string
  grpcService: string
  grpcMethod: string
  grpcCallType: GrpcCallType
  grpcMessageJson: string
  grpcMetadata: KvRow[]
  wsSendText: string
  wsFrameType: WsFrameType
  // Execution result state
  running: boolean
  activeRequestId: string | null
  lastError: DesktopHostError | null
  httpResult: DebugHttpResult | null
  graphqlResult: DebugGraphQlResult | null
  graphqlSchema: JsonValue | null
  sseResult: SseStreamResult | null
  sseEvents: SseReceivedEvent[]
  sseStreamEntries: SseStreamEntry[]
  sseStreamSeq: number
  sseStreamTruncated: boolean
  wsStatus: WsConnectionStatus
  wsSessionId: string | null
  wsHandshakeInfo: DebugWsConnectResponse | null
  wsResult: WsSessionResult | null
  wsFrames: WsFrameMessage[]
  wsStreamEntries: WsStreamEntry[]
  wsStreamSeq: number
  wsStreamTruncated: boolean
  grpcResult: DebugGrpcResult | null
  protoInspect: ProtoInspectResult | null
  schemaDiffResult: SchemaDiffResult | null
  templatizeResult: TemplatizeResult | null
  activeResponseTab: DebugResponseTab
  responseExpanded: boolean
}

const GRAPHQL_INTROSPECTION_QUERY = `query IntrospectionQuery {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types {
      kind
      name
      description
      fields(includeDeprecated: true) {
        name
        description
      }
    }
  }
}`

function createDefaultTabDebugState(seed?: Partial<TabDebugState>): TabDebugState {
  const protocol: ProtocolKind = seed?.protocol ?? 'http'
  return {
    url: '',
    method: defaultMethodForProtocol(protocol),
    protocol,
    params: [],
    pathParams: [],
    headers: [],
    disabledAutoHeaders: [],
    bodyMode: protocol === 'http' ? 'none' : 'json',
    bodyText: '',
    multipartFields: [],
    binaryFilePath: '',
    auth: createDefaultAuthSpec(),
    extractRules: [],
    settings: createDefaultSettingsSpec(),
    graphqlQuery: 'query {\n  \n}',
    graphqlVariables: '{}',
    graphqlOperationName: '',
    grpcService: '',
    grpcMethod: '',
    grpcCallType: 'unary',
    grpcMessageJson: '{}',
    grpcMetadata: [],
    wsSendText: '',
    wsFrameType: 'text',
    running: false,
    activeRequestId: null,
    lastError: null,
    httpResult: null,
    graphqlResult: null,
    graphqlSchema: null,
    sseResult: null,
    sseEvents: [],
    sseStreamEntries: [],
    sseStreamSeq: 0,
    sseStreamTruncated: false,
    wsStatus: 'idle',
    wsSessionId: null,
    wsHandshakeInfo: null,
    wsResult: null,
    wsFrames: [],
    wsStreamEntries: [],
    wsStreamSeq: 0,
    wsStreamTruncated: false,
    grpcResult: null,
    protoInspect: null,
    schemaDiffResult: null,
    templatizeResult: null,
    activeResponseTab: protocol === 'sse' || protocol === 'websocket' ? 'stream' : 'body',
    responseExpanded: false,
    ...seed,
  }
}

function appendBounded<T>(list: T[], item: T, maxItems = MAX_STREAM_ITEMS): void {
  list.push(item)
  if (list.length > maxItems) {
    list.splice(0, list.length - maxItems)
  }
}

function prependBounded<T>(list: T[], item: T, maxItems = MAX_STREAM_ITEMS): boolean {
  list.unshift(item)
  if (list.length > maxItems) {
    list.length = maxItems
    return true
  }
  return false
}

function rowsToRecord(rows: KvRow[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of rows) {
    if (!row.enabled) continue
    const key = row.key.trim()
    if (!key) continue
    out[key] = row.value
  }
  return out
}

function resolveApiDebugUrl(api: ApiSpec, baseUrl?: string): string {
  const rawPath = api.path.trim()
  const normalizedBase = (baseUrl ?? '').trim().replace(/\/+$/, '')

  if (api.protocol === 'grpc') {
    return normalizedBase || 'http://127.0.0.1:9000'
  }

  if (
    rawPath.startsWith('http://') ||
    rawPath.startsWith('https://') ||
    rawPath.startsWith('ws://') ||
    rawPath.startsWith('wss://') ||
    rawPath.startsWith('${')
  ) {
    return rawPath
  }

  if (!normalizedBase) {
    return rawPath
  }

  const effectiveBase =
    api.protocol === 'websocket'
      ? normalizedBase.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
      : normalizedBase
  const joinedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  return `${effectiveBase}${joinedPath}`
}

function parseGrpcPathSegments(path: string): { service: string; method: string } {
  const cleaned = path.trim().replace(/^\/+/, '')
  const slashIdx = cleaned.indexOf('/')
  if (slashIdx > 0 && slashIdx < cleaned.length - 1) {
    return {
      service: cleaned.slice(0, slashIdx),
      method: cleaned.slice(slashIdx + 1),
    }
  }
  return { service: '', method: '' }
}

function parseJsonOrThrow(raw: string, fieldLabelZh: string, fieldLabelEn: string): JsonValue {
  try {
    return JSON.parse(raw) as JsonValue
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err)
    const hostErr: DesktopHostError = {
      code: 'debug.invalid_json',
      message_zh: `${fieldLabelZh} 不是合法的 JSON`,
      message_en: `${fieldLabelEn} is not valid JSON`,
      details: detail,
    }
    throw hostErr
  }
}

function extractActualJsonFromState(state: TabDebugState): JsonValue | null {
  if (state.protocol === 'http' && state.httpResult) {
    if (state.httpResult.body_json !== null) {
      return state.httpResult.body_json
    }
    const trimmed = state.httpResult.body_text.trim()
    if (trimmed) {
      return parseJsonOrThrow(trimmed, 'HTTP 响应体', 'HTTP response body')
    }
  }
  if (state.protocol === 'graphql' && state.graphqlResult) {
    if (state.graphqlResult.data !== null) {
      return state.graphqlResult.data
    }
    const trimmed = state.graphqlResult.raw_body.trim()
    if (trimmed) {
      return parseJsonOrThrow(trimmed, 'GraphQL 响应体', 'GraphQL response body')
    }
  }
  if (state.protocol === 'grpc' && state.grpcResult && state.grpcResult.response_messages.length > 0) {
    return state.grpcResult.response_messages.length === 1
      ? state.grpcResult.response_messages[0]
      : state.grpcResult.response_messages
  }
  return null
}

export const useDebugStore = defineStore('debug', () => {
  let client: HostClient = hostClient
  const requestSeqMap = new Map<string, number>()

  const tabStates = ref<Record<string, TabDebugState>>({})
  const outboundConsole = ref<OutboundConsoleEntry[]>([])

  function pushConsoleEntry(entry: OutboundConsoleEntry): void {
    outboundConsole.value.unshift(entry)
    if (outboundConsole.value.length > MAX_CONSOLE_ITEMS) {
      outboundConsole.value.splice(MAX_CONSOLE_ITEMS)
    }
  }

  function clearOutboundConsole(): void {
    outboundConsole.value = []
  }

  function bumpRequestSeq(tabId: string): number {
    const next = (requestSeqMap.get(tabId) ?? 0) + 1
    requestSeqMap.set(tabId, next)
    return next
  }

  function isCurrentRequest(tabId: string, state: TabDebugState, reqId: number): boolean {
    return tabStates.value[tabId] === state && requestSeqMap.get(tabId) === reqId
  }

  function setClient(customClient: HostClient): void {
    client = customClient
  }

  function ensureTabState(tabId: string, seed?: Partial<TabDebugState>): TabDebugState {
    const existing = tabStates.value[tabId]
    if (existing) {
      return existing
    }
    const created = createDefaultTabDebugState(seed)
    tabStates.value[tabId] = created
    return tabStates.value[tabId]
  }

  function getTabState(tabId: string): TabDebugState | null {
    return tabStates.value[tabId] ?? null
  }

  function hydrateFromApi(tabId: string, api: ApiSpec, baseUrl?: string): TabDebugState {
    const url = resolveApiDebugUrl(api, baseUrl)
    const params = api.protocol === 'grpc' ? [] : parseQueryParamsFromUrl(url)
    const method = (api.method || defaultMethodForProtocol(api.protocol)).toUpperCase()
    const pathGrpc = api.protocol === 'grpc' ? parseGrpcPathSegments(api.path) : { service: '', method: '' }

    const defaultHeaders: KvRow[] =
      api.protocol === 'graphql' ||
      (api.protocol === 'http' && (method === 'POST' || method === 'PUT' || method === 'PATCH'))
        ? [createKvRow('Content-Type', 'application/json', true)]
        : []

    const next = createDefaultTabDebugState({
      url,
      method,
      protocol: api.protocol,
      params,
      headers: defaultHeaders,
      bodyMode:
        api.protocol === 'http' && (method === 'POST' || method === 'PUT' || method === 'PATCH')
          ? 'json'
          : 'none',
      grpcService: api.grpc?.service || pathGrpc.service,
      grpcMethod: api.grpc?.method_name || pathGrpc.method,
      grpcCallType: api.grpc?.call_type ?? 'unary',
      activeResponseTab:
        api.protocol === 'sse' || api.protocol === 'websocket' ? 'stream' : 'body',
    })

    bumpRequestSeq(tabId)
    tabStates.value[tabId] = next
    return tabStates.value[tabId]
  }

  function hydrateFromSavedRequest(tabId: string, req: SavedRequestSpec): TabDebugState {
    const params =
      req.protocol === 'grpc'
        ? req.params.map((item) =>
            createKvRow(item.key, item.value, item.enabled, item.description || undefined),
          )
        : req.params.length > 0
          ? req.params.map((item) =>
              createKvRow(item.key, item.value, item.enabled, item.description || undefined),
            )
          : parseQueryParamsFromUrl(req.url)

    const headers = req.headers.map((item) =>
      createKvRow(item.key, item.value, item.enabled, item.description || undefined),
    )
    const grpcMetadata = req.grpc_metadata.map((item) =>
      createKvRow(item.key, item.value, item.enabled, item.description || undefined),
    )

    const next = createDefaultTabDebugState({
      url: req.url,
      method: (req.method || defaultMethodForProtocol(req.protocol)).toUpperCase(),
      protocol: req.protocol,
      params,
      pathParams: (req.path_params ?? []).map((item) =>
        createKvRow(item.key, item.value, item.enabled, item.description || undefined),
      ),
      headers,
      disabledAutoHeaders: [...(req.disabled_auto_headers ?? [])],
      bodyMode: normalizeBodyMode(req.body_mode),
      bodyText: req.body_text,
      multipartFields: cloneValue(req.multipart_fields ?? []),
      binaryFilePath: req.binary_file_path ?? '',
      auth: req.auth ? cloneValue(req.auth) : createDefaultAuthSpec(),
      extractRules: cloneValue(req.extract_rules ?? []),
      settings: req.settings ? cloneValue(req.settings) : createDefaultSettingsSpec(),
      graphqlQuery: req.graphql_query || 'query {\n  \n}',
      graphqlVariables: req.graphql_variables || '{}',
      graphqlOperationName: req.graphql_operation_name,
      grpcService: req.grpc_service,
      grpcMethod: req.grpc_method,
      grpcCallType: req.grpc_call_type ?? 'unary',
      grpcMessageJson: req.grpc_message_json || '{}',
      grpcMetadata,
      wsSendText: req.ws_send_text,
      wsFrameType: req.ws_frame_type ?? 'text',
      activeResponseTab:
        req.protocol === 'sse' || req.protocol === 'websocket' ? 'stream' : 'body',
    })

    bumpRequestSeq(tabId)
    tabStates.value[tabId] = next
    return tabStates.value[tabId]
  }

  function applyHydratedDebugRequest(tabId: string, hydrated: MockToDebugHydration): TabDebugState {
    const next = createDefaultTabDebugState({
      url: hydrated.url,
      method: hydrated.method,
      protocol: hydrated.protocol,
      params: hydrated.params,
      headers: hydrated.headers,
      bodyMode: hydrated.bodyMode,
      bodyText: hydrated.bodyText,
      graphqlQuery: hydrated.graphqlQuery,
      graphqlVariables: hydrated.graphqlVariables,
      graphqlOperationName: hydrated.graphqlOperationName,
      grpcService: hydrated.grpcService,
      grpcMethod: hydrated.grpcMethod,
      grpcCallType: hydrated.grpcCallType,
      grpcMessageJson: hydrated.grpcMessageJson,
      grpcMetadata: hydrated.grpcMetadata,
      wsSendText: hydrated.wsSendText,
      wsFrameType: hydrated.wsFrameType,
      activeResponseTab:
        hydrated.protocol === 'sse' || hydrated.protocol === 'websocket' ? 'stream' : 'body',
    })

    bumpRequestSeq(tabId)
    tabStates.value[tabId] = next
    return tabStates.value[tabId]
  }

  function hydrateFromMockRoute(
    tabId: string,
    api: ApiSpec,
    mockPort: number,
    stub?: ExampleStub | null,
  ): TabDebugState {
    return applyHydratedDebugRequest(tabId, buildDebugRequestFromMockRoute(api, mockPort, stub))
  }

  function hydrateFromTrafficItem(
    tabId: string,
    item: TrafficRecordItem,
    mockPort: number,
  ): TabDebugState {
    return applyHydratedDebugRequest(tabId, buildDebugRequestFromTrafficItem(item, mockPort))
  }

  function hydrateFromCaptureDetail(
    tabId: string,
    detail: CaptureEntryDetail,
  ): TabDebugState {
    const draft = buildDebugRequestFromCaptureDetail(detail)
    const contentType =
      draft.headers.find((h) => h.key.toLowerCase() === 'content-type')?.value ?? ''
    const bodyMode =
      draft.body.length > 0
        ? normalizeBodyMode(inferBodyModeFromContentType(contentType))
        : 'none'
    return applyHydratedDebugRequest(tabId, {
      title: draft.title,
      protocol: draft.protocol,
      method: draft.method,
      url: draft.url,
      params: parseQueryParamsFromUrl(draft.url),
      headers: draft.headers.map((h) => createKvRow(h.key, h.value, h.enabled)),
      bodyMode,
      bodyText: draft.body,
      graphqlQuery: '',
      graphqlVariables: '{}',
      graphqlOperationName: '',
      grpcService: '',
      grpcMethod: '',
      grpcCallType: 'unary',
      grpcMessageJson: '{}',
      grpcMetadata: [],
      wsSendText: '',
      wsFrameType: 'text',
    })
  }

  function hydrateFromHistory(tabId: string, rec: DebugHistoryRecord): TabDebugState {
    const existing = tabStates.value[tabId]
    if (existing?.running && existing.activeRequestId) {
      void cancelActiveRequest(tabId)
    }

    const snap = parseHistorySnapshot(rec)
    const hasBody = Boolean(snap.bodyPreview && !isMaskedSecretPlaceholder(snap.bodyPreview))
    const next = createDefaultTabDebugState({
      protocol: 'http',
      method: (rec.method || 'GET').toUpperCase(),
      url: rec.url,
      params: parseQueryParamsFromUrl(rec.url),
      headers: snap.headers.map(([k, v]) => createKvRow(k, v, true)),
      bodyMode: hasBody ? normalizeBodyMode(inferBodyModeFromContentType(snap.contentType)) : 'none',
      bodyText: hasBody ? snap.bodyPreview : '',
      activeResponseTab: 'body',
      responseExpanded: false,
    })

    bumpRequestSeq(tabId)
    tabStates.value[tabId] = next
    return tabStates.value[tabId]
  }

  function syncUrlFromParams(tabId: string): void {
    const state = tabStates.value[tabId]
    if (!state || state.protocol === 'grpc') return
    state.url = applyQueryParamsToUrl(state.url, state.params)
  }

  function syncParamsFromUrl(tabId: string, nextUrl: string): void {
    const state = tabStates.value[tabId]
    if (!state || state.protocol === 'grpc') return
    state.url = nextUrl
    state.params = parseQueryParamsFromUrl(nextUrl)
  }

  async function executeActiveProtocol(
    tabId: string,
    workspaceId: string | null,
    envSlug: string | null,
    assertions?: AssertionSpec[],
  ): Promise<void> {
    const state = ensureTabState(tabId)
    const reqId = bumpRequestSeq(tabId)
    state.running = true
    state.responseExpanded = true
    state.lastError = null

    try {
      const headers = rowsToRecord(state.headers)

      switch (state.protocol) {
        case 'http': {
          const requestId = `dbg-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${reqId}`}`
          state.activeRequestId = requestId
          const effectiveUrl =
            state.params.length > 0 ? applyQueryParamsToUrl(state.url, state.params) : state.url
          const pathParamsRecord = rowsToRecord(state.pathParams)
          const isTextBody =
            state.bodyMode !== 'none' &&
            state.bodyMode !== 'multipart' &&
            state.bodyMode !== 'binary'
          const body = isTextBody ? state.bodyText : null
          const result = await client.debugExecuteHttp({
            request_id: requestId,
            workspace_id: workspaceId,
            env_slug: envSlug,
            method: state.method.toUpperCase() || 'GET',
            url: effectiveUrl,
            headers,
            body_mode: state.bodyMode,
            body,
            multipart_fields: state.bodyMode === 'multipart' ? cloneValue(state.multipartFields) : [],
            binary_file_path:
              state.bodyMode === 'binary' && state.binaryFilePath.trim()
                ? state.binaryFilePath.trim()
                : null,
            auth: state.auth.kind !== 'none' ? cloneValue(state.auth) : null,
            path_params: pathParamsRecord,
            disabled_auto_headers: [...state.disabledAutoHeaders],
            timeout_ms: state.settings.timeout_ms,
            follow_redirects: state.settings.follow_redirects,
            max_redirects: state.settings.max_redirects,
            max_response_bytes: state.settings.max_response_bytes,
            insecure_tls: state.settings.insecure_tls,
            auto_decompress: state.settings.auto_decompress,
            assertions: assertions ?? [],
            extract_rules: cloneValue(state.extractRules),
            record_history: true,
          })
          if (!isCurrentRequest(tabId, state, reqId)) return
          state.httpResult = markRaw(result)
          state.activeResponseTab = 'body'
          pushConsoleEntry({
            id: requestId,
            tabId,
            timestamp: new Date().toISOString(),
            method: result.resolved_request?.method ?? (state.method.toUpperCase() || 'GET'),
            url: result.resolved_request?.url ?? result.final_url,
            status: result.status,
            latencyMs: result.timings.total_ms,
            sizeBytes: result.body_size_bytes,
            requestHeaders: result.resolved_request?.headers ?? {},
            responseHeaders: result.headers,
            bodyPreview: result.body_text.slice(0, 4096),
            decompressedFrom: result.decompressed_from ?? null,
            redirectCount: result.redirect_count ?? 0,
            errorMessage: null,
          })
          break
        }

        case 'graphql': {
          const effectiveUrl =
            state.params.length > 0 ? applyQueryParamsToUrl(state.url, state.params) : state.url
          const trimmedVars = state.graphqlVariables.trim()
          const variables = trimmedVars
            ? parseJsonOrThrow(trimmedVars, 'GraphQL Variables', 'GraphQL Variables')
            : null
          const result = await client.debugExecuteGraphQl({
            workspace_id: workspaceId,
            env_slug: envSlug,
            url: effectiveUrl,
            query: state.graphqlQuery,
            operation_name: state.graphqlOperationName.trim() || null,
            variables,
            headers,
          })
          if (!isCurrentRequest(tabId, state, reqId)) return
          state.graphqlResult = markRaw(result)
          state.activeResponseTab = 'body'
          break
        }

        case 'sse': {
          const requestId = `sse-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${reqId}`}`
          state.activeRequestId = requestId
          const effectiveUrl =
            state.params.length > 0 ? applyQueryParamsToUrl(state.url, state.params) : state.url
          state.sseEvents = []
          state.sseStreamEntries = []
          state.sseStreamSeq = 0
          state.sseStreamTruncated = false
          state.sseResult = null
          state.activeResponseTab = 'stream'
          const result = await client.debugExecuteSse(
            {
              request_id: requestId,
              workspace_id: workspaceId,
              env_slug: envSlug,
              url: effectiveUrl,
              method: state.method.toUpperCase() || 'GET',
              headers,
              body: state.bodyMode === 'none' ? null : state.bodyText,
              timeout_ms: state.settings.timeout_ms,
              unlimited_stream: true,
            },
            (ev) => {
              if (!isCurrentRequest(tabId, state, reqId)) return
              appendBounded(state.sseEvents, ev, MAX_STREAM_ITEMS)
              if (
                prependBounded(
                  state.sseStreamEntries,
                  {
                    seq: ++state.sseStreamSeq,
                    ts: Date.now(),
                    event: ev.event || 'message',
                    id: ev.id,
                    data: ev.data,
                  },
                  MAX_STREAM_ITEMS,
                )
              ) {
                state.sseStreamTruncated = true
              }
            },
          )
          if (!isCurrentRequest(tabId, state, reqId)) return
          state.sseResult = markRaw(result)
          if (state.sseEvents.length === 0 && result.events.length > 0) {
            for (const ev of result.events) {
              appendBounded(state.sseEvents, ev, MAX_STREAM_ITEMS)
              if (
                prependBounded(
                  state.sseStreamEntries,
                  {
                    seq: ++state.sseStreamSeq,
                    ts: Date.now(),
                    event: ev.event || 'message',
                    id: ev.id,
                    data: ev.data,
                  },
                  MAX_STREAM_ITEMS,
                )
              ) {
                state.sseStreamTruncated = true
              }
            }
          }
          break
        }

        case 'websocket': {
          const effectiveUrl =
            state.params.length > 0 ? applyQueryParamsToUrl(state.url, state.params) : state.url
          state.wsFrames = []
          state.wsStreamEntries = []
          state.wsStreamSeq = 0
          state.wsStreamTruncated = false
          state.wsResult = null
          state.activeResponseTab = 'stream'
          const outboundFrames: WsFrameMessage[] =
            state.wsSendText.length > 0
              ? [{ frame_type: state.wsFrameType, payload: state.wsSendText }]
              : []
          const result = await client.debugExecuteWs(
            {
              workspace_id: workspaceId,
              env_slug: envSlug,
              url: effectiveUrl,
              headers,
              outbound_frames: outboundFrames,
            },
            (frame) => {
              if (!isCurrentRequest(tabId, state, reqId)) return
              appendBounded(state.wsFrames, frame, MAX_STREAM_ITEMS)
              if (
                prependBounded(
                  state.wsStreamEntries,
                  {
                    seq: ++state.wsStreamSeq,
                    ts: Date.now(),
                    dir: 'in',
                    frame_type: frame.frame_type,
                    payload: frame.payload,
                  },
                  MAX_STREAM_ITEMS,
                )
              ) {
                state.wsStreamTruncated = true
              }
            },
          )
          if (!isCurrentRequest(tabId, state, reqId)) return
          state.wsResult = markRaw(result)
          if (state.wsFrames.length === 0 && result.received_frames.length > 0) {
            for (const frame of result.received_frames) {
              appendBounded(state.wsFrames, frame, MAX_STREAM_ITEMS)
              if (
                prependBounded(
                  state.wsStreamEntries,
                  {
                    seq: ++state.wsStreamSeq,
                    ts: Date.now(),
                    dir: 'in',
                    frame_type: frame.frame_type,
                    payload: frame.payload,
                  },
                  MAX_STREAM_ITEMS,
                )
              ) {
                state.wsStreamTruncated = true
              }
            }
          }
          break
        }

        case 'grpc': {
          const trimmedMsg = state.grpcMessageJson.trim()
          let requestMessages: JsonValue[] = []
          if (trimmedMsg) {
            const parsed = parseJsonOrThrow(trimmedMsg, 'gRPC 请求消息', 'gRPC request message')
            requestMessages = Array.isArray(parsed) ? parsed : [parsed]
          }
          const result = await client.debugExecuteGrpc(
            {
              workspace_id: workspaceId,
              env_slug: envSlug,
              endpoint: state.url,
              service: state.grpcService.trim(),
              method_name: state.grpcMethod.trim(),
              call_type: state.grpcCallType,
              metadata: rowsToRecord(state.grpcMetadata),
              request_messages: requestMessages,
            },
            workspaceId,
          )
          if (!isCurrentRequest(tabId, state, reqId)) return
          state.grpcResult = markRaw(result)
          state.activeResponseTab = 'body'
          break
        }
      }
    } catch (err: unknown) {
      if (isCurrentRequest(tabId, state, reqId)) {
        const parsed = parseHostError(err)
        if (parsed.code !== 'debug.cancelled' || state.protocol !== 'sse') {
          state.lastError = parsed
        }
        if (parsed.code !== 'debug.cancelled' && state.protocol === 'http') {
          pushConsoleEntry({
            id: state.activeRequestId ?? `err-${Date.now()}`,
            tabId,
            timestamp: new Date().toISOString(),
            method: state.method.toUpperCase() || 'GET',
            url: state.url,
            status: null,
            latencyMs: null,
            sizeBytes: null,
            requestHeaders: {},
            responseHeaders: {},
            bodyPreview: '',
            decompressedFrom: null,
            redirectCount: 0,
            errorMessage: parsed.message_zh || parsed.message_en,
          })
        }
      }
    } finally {
      if (isCurrentRequest(tabId, state, reqId)) {
        state.running = false
        state.activeRequestId = null
      }
    }
  }

  async function introspectGraphQl(
    tabId: string,
    workspaceId: string | null,
    envSlug: string | null,
  ): Promise<JsonValue | null> {
    const state = ensureTabState(tabId)
    const reqId = bumpRequestSeq(tabId)
    state.running = true
    state.responseExpanded = true
    state.lastError = null
    try {
      const effectiveUrl =
        state.params.length > 0 ? applyQueryParamsToUrl(state.url, state.params) : state.url
      const result = await client.debugExecuteGraphQl({
        workspace_id: workspaceId,
        env_slug: envSlug,
        url: effectiveUrl,
        query: GRAPHQL_INTROSPECTION_QUERY,
        operation_name: 'IntrospectionQuery',
        variables: null,
        headers: rowsToRecord(state.headers),
      })
      if (!isCurrentRequest(tabId, state, reqId)) return null
      state.graphqlSchema =
        result.data !== null && typeof result.data === 'object'
          ? markRaw(result.data)
          : result.data
      state.activeResponseTab = 'schema'
      return result.data
    } catch (err: unknown) {
      if (isCurrentRequest(tabId, state, reqId)) {
        state.lastError = parseHostError(err)
      }
      return null
    } finally {
      if (isCurrentRequest(tabId, state, reqId)) {
        state.running = false
      }
    }
  }

  async function runSchemaDiff(
    tabId: string,
    expectedJson: JsonValue | string,
    reportExtraFields = true,
  ): Promise<SchemaDiffResult | null> {
    const state = ensureTabState(tabId)
    state.responseExpanded = true
    state.lastError = null
    try {
      const actual = extractActualJsonFromState(state)
      if (actual === null) {
        state.lastError = {
          code: 'debug.no_response_json',
          message_zh: '请先发起调试请求获取 JSON 响应后再运行契约对比',
          message_en: 'Send a request returning JSON before running Schema Diff',
        }
        return null
      }
      const expected =
        typeof expectedJson === 'string'
          ? parseJsonOrThrow(expectedJson, '预期 JSON 契约', 'Expected JSON contract')
          : expectedJson
      const diff = await client.matcherSchemaDiff({
        expected,
        actual,
        options: { report_extra_fields: reportExtraFields },
      })
      if (tabStates.value[tabId] !== state) return null
      state.schemaDiffResult = diff
      state.activeResponseTab = 'schema_diff'
      return diff
    } catch (err: unknown) {
      if (tabStates.value[tabId] === state) {
        state.lastError = parseHostError(err)
      }
      return null
    }
  }

  async function runTemplatize(tabId: string): Promise<TemplatizeResult | null> {
    const state = ensureTabState(tabId)
    state.lastError = null
    try {
      const actual = extractActualJsonFromState(state)
      if (actual === null) {
        state.lastError = {
          code: 'debug.no_response_json',
          message_zh: '请先发起调试请求获取 JSON 响应后再执行模板化沉淀',
          message_en: 'Send a request returning JSON before running Templatize',
        }
        return null
      }
      const templatized = await client.matcherTemplatize({ input: actual })
      if (tabStates.value[tabId] !== state) return null
      state.templatizeResult = templatized
      return templatized
    } catch (err: unknown) {
      if (tabStates.value[tabId] === state) {
        state.lastError = parseHostError(err)
      }
      return null
    }
  }

  async function inspectProto(
    tabId: string,
    workspaceId: string | null,
    inlineProtoSources?: Record<string, string> | null,
  ): Promise<ProtoInspectResult | null> {
    const state = ensureTabState(tabId)
    state.lastError = null
    try {
      const services = await client.protoInspect(workspaceId, inlineProtoSources ?? null)
      if (tabStates.value[tabId] !== state) return null
      state.protoInspect = services
      if (!state.grpcService && services.length > 0) {
        const firstSvc = services[0]
        state.grpcService = firstSvc.full_name
        if (!state.grpcMethod && firstSvc.methods.length > 0) {
          state.grpcMethod = firstSvc.methods[0].name
          state.grpcCallType = firstSvc.methods[0].call_type
        }
      }
      return services
    } catch (err: unknown) {
      if (tabStates.value[tabId] === state) {
        state.lastError = parseHostError(err)
      }
      return null
    }
  }

  function pushWsStreamEntry(
    state: TabDebugState,
    entry: Omit<WsStreamEntry, 'seq' | 'ts'>,
  ): void {
    if (
      prependBounded(
        state.wsStreamEntries,
        {
          seq: ++state.wsStreamSeq,
          ts: Date.now(),
          ...entry,
        },
        MAX_STREAM_ITEMS,
      )
    ) {
      state.wsStreamTruncated = true
    }
  }

  async function connectWebSocket(
    tabId: string,
    workspaceId: string | null,
    envSlug: string | null,
  ): Promise<boolean> {
    const state = ensureTabState(tabId)
    if (state.wsSessionId) {
      await disconnectWebSocket(tabId)
    }
    const reqId = bumpRequestSeq(tabId)
    const sessionId = `ws-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${reqId}`}`
    const effectiveUrl =
      state.params.length > 0 ? applyQueryParamsToUrl(state.url, state.params) : state.url
    const headers = rowsToRecord(state.headers)

    state.wsSessionId = sessionId
    state.wsStatus = 'connecting'
    state.wsHandshakeInfo = null
    state.wsResult = null
    state.wsFrames = []
    state.wsStreamEntries = []
    state.wsStreamSeq = 0
    state.wsStreamTruncated = false
    state.running = true
    state.activeRequestId = sessionId
    state.responseExpanded = true
    state.activeResponseTab = 'stream'
    state.lastError = null
    let earlyClosedCleanly = false

    try {
      const res = await client.debugWsConnect(
        {
          session_id: sessionId,
          workspace_id: workspaceId,
          env_slug: envSlug,
          url: effectiveUrl,
          headers,
          timeout_ms: state.settings.timeout_ms,
        },
        (ev) => {
          if (tabStates.value[tabId] !== state || state.wsSessionId !== sessionId) return
          if (ev.kind === 'frame') {
            appendBounded(state.wsFrames, ev.frame, MAX_STREAM_ITEMS)
            pushWsStreamEntry(state, {
              dir: 'in',
              frame_type: ev.frame.frame_type,
              payload: ev.frame.payload,
            })
            return
          }
          if (ev.kind === 'error') {
            state.lastError = ev.error
            pushWsStreamEntry(state, {
              dir: 'system',
              frame_type: 'system',
              payload: ev.error.message_zh || ev.error.message_en,
              systemKind: 'error',
            })
            return
          }
          if (ev.kind === 'closed') {
            earlyClosedCleanly = ev.closed_cleanly
            state.wsStatus = 'closed'
            state.wsSessionId = null
            state.activeRequestId = null
            state.running = false
            const abnormal = !ev.closed_cleanly || (ev.code !== null && ev.code !== 1000 && ev.code !== 1001)
            pushWsStreamEntry(state, {
              dir: 'system',
              frame_type: 'system',
              payload: abnormal
                ? `closed:${ev.code ?? 'abnormal'}`
                : 'disconnected',
              systemKind: abnormal ? 'abnormal_close' : 'disconnected',
              closeCode: ev.code,
              closeReason: ev.reason,
            })
            if (state.wsHandshakeInfo) {
              state.wsResult = markRaw({
                status_code: state.wsHandshakeInfo.status_code,
                negotiated_subprotocol: state.wsHandshakeInfo.negotiated_subprotocol,
                response_headers: state.wsHandshakeInfo.response_headers,
                received_frames: [...state.wsFrames],
                closed_cleanly: ev.closed_cleanly,
                timed_out: false,
                total_ms: state.wsHandshakeInfo.handshake_ms,
              })
            }
          }
        },
      )

      if (!isCurrentRequest(tabId, state, reqId)) {
        // Close any late-completed handshake session so no orphan socket leaks.
        void client.debugWsDisconnect(res.session_id).catch(() => {})
        return false
      }

      state.wsHandshakeInfo = res
      state.wsResult = markRaw({
        status_code: res.status_code,
        negotiated_subprotocol: res.negotiated_subprotocol,
        response_headers: res.response_headers,
        received_frames: [...state.wsFrames],
        closed_cleanly: earlyClosedCleanly,
        timed_out: false,
        total_ms: res.handshake_ms,
      })
      if (state.wsSessionId === sessionId) {
        state.wsStatus = 'connected'
        state.running = false
        pushWsStreamEntry(state, {
          dir: 'system',
          frame_type: 'system',
          payload: 'connected',
          systemKind: 'connected',
        })
      }
      return true
    } catch (err: unknown) {
      if (isCurrentRequest(tabId, state, reqId)) {
        const parsed = parseHostError(err)
        state.wsStatus = 'closed'
        state.wsSessionId = null
        state.activeRequestId = null
        state.running = false
        if (parsed.code !== 'debug.cancelled') {
          state.lastError = parsed
          pushWsStreamEntry(state, {
            dir: 'system',
            frame_type: 'system',
            payload: parsed.message_zh || parsed.message_en,
            systemKind: 'error',
          })
        } else {
          pushWsStreamEntry(state, {
            dir: 'system',
            frame_type: 'system',
            payload: 'disconnected',
            systemKind: 'disconnected',
          })
        }
      }
      return false
    }
  }

  async function sendWebSocketFrame(
    tabId: string,
    workspaceId: string | null,
    envSlug: string | null,
    overrideFrame?: WsFrameMessage,
  ): Promise<boolean> {
    const state = tabStates.value[tabId]
    if (!state || state.wsStatus !== 'connected' || !state.wsSessionId) {
      return false
    }
    const sessionId = state.wsSessionId
    const frame: WsFrameMessage = overrideFrame ?? {
      frame_type: state.wsFrameType,
      payload: state.wsSendText,
    }
    state.lastError = null
    try {
      const sent = await client.debugWsSend({
        session_id: sessionId,
        workspace_id: workspaceId,
        env_slug: envSlug,
        frame,
      })
      if (tabStates.value[tabId] === state) {
        pushWsStreamEntry(state, {
          dir: 'out',
          frame_type: sent.frame_type,
          payload: sent.payload,
        })
      }
      return true
    } catch (err: unknown) {
      if (tabStates.value[tabId] === state) {
        const parsed = parseHostError(err)
        state.lastError = parsed
        if (parsed.code === 'ws.not_connected') {
          state.wsStatus = 'closed'
          state.wsSessionId = null
          state.activeRequestId = null
          state.running = false
        }
      }
      return false
    }
  }

  async function disconnectWebSocket(tabId: string): Promise<boolean> {
    const state = tabStates.value[tabId]
    if (!state) return false
    const sessionId = state.wsSessionId
    if (!sessionId) {
      if (state.wsStatus === 'connecting' || state.wsStatus === 'connected') {
        state.wsStatus = 'closed'
      }
      state.running = false
      state.activeRequestId = null
      return false
    }
    bumpRequestSeq(tabId)
    state.wsSessionId = null
    state.wsStatus = 'closed'
    state.running = false
    state.activeRequestId = null
    pushWsStreamEntry(state, {
      dir: 'system',
      frame_type: 'system',
      payload: 'disconnected',
      systemKind: 'disconnected',
    })
    try {
      return await client.debugWsDisconnect(sessionId)
    } catch {
      return false
    }
  }

  async function cancelActiveRequest(tabId: string): Promise<boolean> {
    const state = tabStates.value[tabId]
    if (!state?.activeRequestId) return false
    try {
      return await client.debugCancelRequest(state.activeRequestId)
    } catch {
      return false
    }
  }

  function cloneTabState(fromTabId: string, toTabId: string): TabDebugState | null {
    const source = tabStates.value[fromTabId]
    if (!source) return null
    const cloned = cloneValue(source)
    cloned.running = false
    cloned.activeRequestId = null
    cloned.wsStatus = 'idle'
    cloned.wsSessionId = null
    cloned.wsHandshakeInfo = null
    bumpRequestSeq(toTabId)
    tabStates.value[toTabId] = cloned
    return tabStates.value[toTabId]
  }

  function setResponseExpanded(tabId: string, expanded: boolean): void {
    const state = ensureTabState(tabId)
    state.responseExpanded = expanded
  }

  function toggleResponseExpanded(tabId: string): void {
    const state = ensureTabState(tabId)
    state.responseExpanded = !state.responseExpanded
  }

  function disposeTabState(tabId: string): void {
    const existing = tabStates.value[tabId]
    if (existing?.wsSessionId) {
      const sid = existing.wsSessionId
      existing.wsSessionId = null
      void client.debugWsDisconnect(sid).catch(() => {})
    } else if (existing?.activeRequestId) {
      const rid = existing.activeRequestId
      existing.activeRequestId = null
      void client.debugCancelRequest(rid).catch(() => {})
    }
    requestSeqMap.delete(tabId)
    delete tabStates.value[tabId]
  }

  return {
    tabStates,
    outboundConsole,
    clearOutboundConsole,
    setClient,
    ensureTabState,
    getTabState,
    hydrateFromApi,
    hydrateFromSavedRequest,
    hydrateFromMockRoute,
    hydrateFromTrafficItem,
    hydrateFromCaptureDetail,
    hydrateFromHistory,
    cloneTabState,
    syncUrlFromParams,
    syncParamsFromUrl,
    executeActiveProtocol,
    connectWebSocket,
    sendWebSocketFrame,
    disconnectWebSocket,
    cancelActiveRequest,
    introspectGraphQl,
    runSchemaDiff,
    runTemplatize,
    inspectProto,
    setResponseExpanded,
    toggleResponseExpanded,
    disposeTabState,
  }
})

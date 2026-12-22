import { ref } from 'vue'
import { defineStore } from 'pinia'
import { hostClient, type HostClient } from '../services/hostClient.ts'
import type {
  ApiSpec,
  AssertionSpec,
  DebugGraphQlResult,
  DebugGrpcResult,
  DebugHttpResult,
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
  wsResult: WsSessionResult | null
  wsFrames: WsFrameMessage[]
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
    wsResult: null,
    wsFrames: [],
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
    return created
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
    return next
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
    return next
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
    return next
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
          state.httpResult = result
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
          state.graphqlResult = result
          state.activeResponseTab = 'body'
          break
        }

        case 'sse': {
          const effectiveUrl =
            state.params.length > 0 ? applyQueryParamsToUrl(state.url, state.params) : state.url
          state.sseEvents = []
          state.sseResult = null
          state.activeResponseTab = 'stream'
          const result = await client.debugExecuteSse(
            {
              workspace_id: workspaceId,
              env_slug: envSlug,
              url: effectiveUrl,
              method: state.method.toUpperCase() || 'GET',
              headers,
              body: state.bodyMode === 'none' ? null : state.bodyText,
            },
            (ev) => {
              if (!isCurrentRequest(tabId, state, reqId)) return
              appendBounded(state.sseEvents, ev, MAX_STREAM_ITEMS)
            },
          )
          if (!isCurrentRequest(tabId, state, reqId)) return
          state.sseResult = result
          if (state.sseEvents.length === 0 && result.events.length > 0) {
            for (const ev of result.events) {
              appendBounded(state.sseEvents, ev, MAX_STREAM_ITEMS)
            }
          }
          break
        }

        case 'websocket': {
          const effectiveUrl =
            state.params.length > 0 ? applyQueryParamsToUrl(state.url, state.params) : state.url
          state.wsFrames = []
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
            },
          )
          if (!isCurrentRequest(tabId, state, reqId)) return
          state.wsResult = result
          if (state.wsFrames.length === 0 && result.received_frames.length > 0) {
            for (const frame of result.received_frames) {
              appendBounded(state.wsFrames, frame, MAX_STREAM_ITEMS)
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
          state.grpcResult = result
          state.activeResponseTab = 'body'
          break
        }
      }
    } catch (err: unknown) {
      if (isCurrentRequest(tabId, state, reqId)) {
        const parsed = parseHostError(err)
        state.lastError = parsed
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
      state.graphqlSchema = result.data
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
    bumpRequestSeq(toTabId)
    tabStates.value[toTabId] = cloned
    return cloned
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
    cloneTabState,
    syncUrlFromParams,
    syncParamsFromUrl,
    executeActiveProtocol,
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

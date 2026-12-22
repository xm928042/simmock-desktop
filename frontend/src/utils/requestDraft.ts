import type { TabDebugState } from '../stores/debug.ts'
import type {
  AssertionSpec,
  ProtocolKind,
  RequestKvItem,
  SavedRequestSpec,
} from '../types/host.ts'
import {
  applyQueryParamsToUrl,
  cloneValue,
  createKvRow,
  defaultMethodForProtocol,
  parseQueryParamsFromUrl,
  type KvRow,
} from './apiDraft.ts'

export function extractUrlPath(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  const qIdx = trimmed.indexOf('?')
  const withoutQuery = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed
  if (withoutQuery.startsWith('/')) {
    return withoutQuery
  }
  try {
    const parsed = new URL(withoutQuery)
    return parsed.pathname || '/'
  } catch {
    return null
  }
}

export function defaultPathForProtocol(protocol: ProtocolKind): string {
  switch (protocol) {
    case 'graphql':
      return '/graphql'
    case 'sse':
      return '/events/stream'
    case 'websocket':
      return '/ws/channel'
    case 'grpc':
      return '/demo.Service/UnaryCall'
    case 'http':
    default:
      return '/api/new-request'
  }
}

export function buildLocalMockUrl(
  currentUrl: string,
  protocol: ProtocolKind,
  mockPort: number,
): string {
  const safePort = Number.isInteger(mockPort) && mockPort > 0 ? mockPort : 9000
  const scheme = protocol === 'websocket' ? 'ws' : 'http'
  const origin = `${scheme}://127.0.0.1:${safePort}`

  if (protocol === 'grpc') {
    return origin
  }

  const trimmed = currentUrl.trim()
  if (!trimmed) {
    return `${origin}${defaultPathForProtocol(protocol)}`
  }

  if (trimmed.startsWith('/')) {
    return `${origin}${trimmed}`
  }

  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname || '/'
    return `${origin}${pathname}${parsed.search}${parsed.hash}`
  } catch {
    const qIdx = trimmed.indexOf('?')
    const pathPart = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed
    const queryPart = qIdx >= 0 ? trimmed.slice(qIdx) : ''
    const cleanPath = pathPart.startsWith('/')
      ? pathPart
      : extractUrlPath(trimmed) || defaultPathForProtocol(protocol)
    return `${origin}${cleanPath}${queryPart}`
  }
}

export function kvRowsToRequestKvItems(rows: KvRow[]): RequestKvItem[] {
  return rows.map((row) => ({
    key: row.key,
    value: row.value,
    enabled: Boolean(row.enabled),
    description: row.description ?? '',
  }))
}

export function requestKvItemsToKvRows(items: RequestKvItem[]): KvRow[] {
  return items.map((item) =>
    createKvRow(item.key, item.value, item.enabled, item.description || undefined),
  )
}

export function buildSavedRequestFromDebugState(
  base: SavedRequestSpec,
  state: TabDebugState,
  assertions: AssertionSpec[],
): SavedRequestSpec {
  const next = cloneValue(base)
  const effectiveUrl =
    state.protocol !== 'grpc' && state.params.length > 0
      ? applyQueryParamsToUrl(state.url, state.params)
      : state.url

  next.protocol = state.protocol
  next.method = (state.method || defaultMethodForProtocol(state.protocol)).toUpperCase()
  next.url = effectiveUrl
  next.params = kvRowsToRequestKvItems(
    state.protocol === 'grpc'
      ? state.params
      : state.params.length > 0
        ? state.params
        : parseQueryParamsFromUrl(effectiveUrl),
  )
  next.path_params = kvRowsToRequestKvItems(state.pathParams)
  next.headers = kvRowsToRequestKvItems(state.headers)
  next.disabled_auto_headers = [...state.disabledAutoHeaders]
  next.body_mode = state.bodyMode
  next.body_text = state.bodyText
  next.multipart_fields = cloneValue(state.multipartFields)
  next.binary_file_path = state.binaryFilePath
  next.auth = cloneValue(state.auth)
  next.graphql_query = state.graphqlQuery
  next.graphql_variables = state.graphqlVariables
  next.graphql_operation_name = state.graphqlOperationName
  next.grpc_service = state.grpcService
  next.grpc_method = state.grpcMethod
  next.grpc_call_type = state.grpcCallType
  next.grpc_message_json = state.grpcMessageJson
  next.grpc_metadata = kvRowsToRequestKvItems(state.grpcMetadata)
  next.ws_send_text = state.wsSendText
  next.ws_frame_type = state.wsFrameType
  next.assertions = cloneValue(assertions)
  next.extract_rules = cloneValue(state.extractRules)
  next.settings = cloneValue(state.settings)
  return next
}

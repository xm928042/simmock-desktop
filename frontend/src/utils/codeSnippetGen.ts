import type {
  GrpcCallType,
  MultipartFieldSpec,
  ProtocolKind,
  RequestAuthSpec,
  RequestBodyMode,
  RequestSettingsSpec,
  SimMockProjectEnvelope,
  WsFrameType,
} from '../types/host.ts'
import { applyQueryParamsToUrl, type KvRow } from './apiDraft.ts'
import {
  defaultContentTypeForBodyMode,
  detectSuspectedPlaintextSecret,
} from './httpDebugHelpers.ts'
import { collectWorkspaceVarCatalog } from './varContext.ts'

export type SnippetProtocolGroup = 'http' | 'websocket' | 'grpc'
export type CodeSnippetIndent = '2spaces' | '4spaces' | 'tab'

export interface CodeSnippetOptions {
  multiline: boolean
  indent: CodeSnippetIndent
  followRedirects: boolean
  includeTimeout: boolean
  includeAutoHeaders: boolean
  trimBody: boolean
  resolveVariables: boolean
}

export const DEFAULT_CODE_SNIPPET_OPTIONS: CodeSnippetOptions = {
  multiline: true,
  indent: '2spaces',
  followRedirects: true,
  includeTimeout: true,
  includeAutoHeaders: true,
  trimBody: true,
  resolveVariables: true,
}

export interface SnippetVariableContext {
  envVars: Record<string, string>
  globalVars: Record<string, string>
  interfaceVars: Record<string, string>
  secretKeys: ReadonlySet<string>
}

export interface CodeSnippetTargetMeta {
  id: string
  protocolGroup: SnippetProtocolGroup
  group: string
  language: string
  variant: string
  label: string
  monacoLanguage: string
  keywords: string
}

export interface CodeSnippetResult {
  target: CodeSnippetTargetMeta
  code: string
  hasMaskedSecrets: boolean
  resolvedVarCount: number
  warningKey: string | null
}

export interface SnippetRequestState {
  url: string
  method: string
  protocol: ProtocolKind
  params: KvRow[]
  pathParams: KvRow[]
  headers: KvRow[]
  disabledAutoHeaders: string[]
  bodyMode: RequestBodyMode
  bodyText: string
  multipartFields: MultipartFieldSpec[]
  binaryFilePath: string
  auth: RequestAuthSpec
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

export interface NormalizedHeader {
  key: string
  value: string
}

export interface NormalizedPair {
  key: string
  value: string
}

export interface NormalizedMultipartField {
  key: string
  fieldType: 'text' | 'file'
  value: string
  filePath: string
  contentType: string
}

export interface NormalizedSnippetRequest {
  protocol: ProtocolKind
  protocolGroup: SnippetProtocolGroup
  method: string
  url: string
  isSse: boolean
  isGraphql: boolean
  headers: NormalizedHeader[]
  basicAuth: { username: string; password: string } | null
  bodyMode: RequestBodyMode
  bodyText: string
  urlencodedPairs: NormalizedPair[]
  multipartFields: NormalizedMultipartField[]
  binaryFilePath: string
  contentType: string | null
  insecureTls: boolean
  followRedirects: boolean
  maxRedirects: number
  timeoutMs: number
  includeTimeout: boolean
  timeoutSeconds: number
  wsMessage: string
  wsFrameType: WsFrameType
  grpcEndpoint: string
  grpcPlaintext: boolean
  grpcService: string
  grpcMethod: string
  grpcFullMethod: string
  grpcCallType: GrpcCallType
  grpcMessageJson: string
  grpcMetadata: NormalizedHeader[]
  hasMaskedSecrets: boolean
  resolvedVarCount: number
  warningKey: string | null
}

interface ParsedUrlParts {
  scheme: string
  host: string
  hostname: string
  port: string
  pathWithQuery: string
  pathname: string
  search: string
  isHttps: boolean
}

const SENSITIVE_KEY_RE = /authorization|cookie|api[-_]?key|token|secret/i
const SECRET_PLACEHOLDER = '${SECRET_VALUE}'
const JDK_RESTRICTED_HEADERS = new Set([
  'connection',
  'content-length',
  'expect',
  'host',
  'upgrade',
])
const MAX_VAR_DEPTH = 3

const PLACEHOLDER_URLS: Record<ProtocolKind, string> = {
  http: 'http://127.0.0.1:9000/api/example',
  sse: 'http://127.0.0.1:9000/events/stream',
  graphql: 'http://127.0.0.1:9000/graphql',
  websocket: 'ws://127.0.0.1:9000/ws/channel',
  grpc: '127.0.0.1:50051',
}

export const CODE_SNIPPET_TARGETS: readonly CodeSnippetTargetMeta[] = [
  // HTTP / GraphQL / SSE (40 targets — Postman superset)
  {
    id: 'curl_bash',
    protocolGroup: 'http',
    group: 'cURL',
    language: 'cURL',
    variant: 'Bash',
    label: 'cURL - Bash',
    monacoLanguage: 'shell',
    keywords: 'curl bash sh shell cli linux macos posix terminal',
  },
  {
    id: 'curl_cmd',
    protocolGroup: 'http',
    group: 'cURL',
    language: 'cURL',
    variant: 'Windows CMD',
    label: 'cURL - Windows CMD',
    monacoLanguage: 'bat',
    keywords: 'curl cmd bat windows command prompt cli',
  },
  {
    id: 'curl_powershell',
    protocolGroup: 'http',
    group: 'cURL',
    language: 'cURL',
    variant: 'PowerShell',
    label: 'cURL - PowerShell',
    monacoLanguage: 'powershell',
    keywords: 'curl powershell pwsh ps windows cli',
  },
  {
    id: 'httpie',
    protocolGroup: 'http',
    group: 'CLI',
    language: 'HTTPie',
    variant: 'CLI',
    label: 'HTTPie - CLI',
    monacoLanguage: 'shell',
    keywords: 'httpie http cli shell terminal',
  },
  {
    id: 'wget',
    protocolGroup: 'http',
    group: 'CLI',
    language: 'Wget',
    variant: 'CLI',
    label: 'Wget - CLI',
    monacoLanguage: 'shell',
    keywords: 'wget cli shell download linux',
  },
  {
    id: 'powershell_restmethod',
    protocolGroup: 'http',
    group: 'PowerShell',
    language: 'PowerShell',
    variant: 'Invoke-RestMethod',
    label: 'PowerShell - Invoke-RestMethod',
    monacoLanguage: 'powershell',
    keywords: 'powershell invoke-restmethod pwsh windows irm restmethod',
  },
  {
    id: 'python_requests',
    protocolGroup: 'http',
    group: 'Python',
    language: 'Python',
    variant: 'requests',
    label: 'Python - requests',
    monacoLanguage: 'python',
    keywords: 'python py requests http',
  },
  {
    id: 'python_httpx',
    protocolGroup: 'http',
    group: 'Python',
    language: 'Python',
    variant: 'httpx',
    label: 'Python - httpx',
    monacoLanguage: 'python',
    keywords: 'python py httpx async http',
  },
  {
    id: 'python_http_client',
    protocolGroup: 'http',
    group: 'Python',
    language: 'Python',
    variant: 'http.client',
    label: 'Python - http.client',
    monacoLanguage: 'python',
    keywords: 'python py stdlib http.client urllib',
  },
  {
    id: 'java_okhttp',
    protocolGroup: 'http',
    group: 'Java',
    language: 'Java',
    variant: 'OkHttp',
    label: 'Java - OkHttp',
    monacoLanguage: 'java',
    keywords: 'java okhttp jvm android square',
  },
  {
    id: 'java_httpclient',
    protocolGroup: 'http',
    group: 'Java',
    language: 'Java',
    variant: 'java.net.http.HttpClient',
    label: 'Java - java.net.http.HttpClient',
    monacoLanguage: 'java',
    keywords: 'java httpclient jdk stdlib jvm',
  },
  {
    id: 'java_unirest',
    protocolGroup: 'http',
    group: 'Java',
    language: 'Java',
    variant: 'Unirest',
    label: 'Java - Unirest',
    monacoLanguage: 'java',
    keywords: 'java unirest kong jvm',
  },
  {
    id: 'js_fetch',
    protocolGroup: 'http',
    group: 'JavaScript',
    language: 'JavaScript',
    variant: 'Fetch',
    label: 'JavaScript - Fetch',
    monacoLanguage: 'javascript',
    keywords: 'javascript js browser fetch web',
  },
  {
    id: 'js_jquery',
    protocolGroup: 'http',
    group: 'JavaScript',
    language: 'JavaScript',
    variant: 'jQuery',
    label: 'JavaScript - jQuery',
    monacoLanguage: 'javascript',
    keywords: 'javascript js jquery ajax browser',
  },
  {
    id: 'js_xhr',
    protocolGroup: 'http',
    group: 'JavaScript',
    language: 'JavaScript',
    variant: 'XMLHttpRequest',
    label: 'JavaScript - XMLHttpRequest',
    monacoLanguage: 'javascript',
    keywords: 'javascript js xhr ajax xmlhttprequest browser',
  },
  {
    id: 'node_fetch',
    protocolGroup: 'http',
    group: 'Node.js',
    language: 'Node.js',
    variant: 'Fetch',
    label: 'Node.js - Fetch',
    monacoLanguage: 'javascript',
    keywords: 'node nodejs js fetch undici',
  },
  {
    id: 'node_axios',
    protocolGroup: 'http',
    group: 'Node.js',
    language: 'Node.js',
    variant: 'Axios',
    label: 'Node.js - Axios',
    monacoLanguage: 'javascript',
    keywords: 'node nodejs js axios http',
  },
  {
    id: 'node_native',
    protocolGroup: 'http',
    group: 'Node.js',
    language: 'Node.js',
    variant: 'http / https',
    label: 'Node.js - http / https',
    monacoLanguage: 'javascript',
    keywords: 'node nodejs native http https builtin',
  },
  {
    id: 'node_request',
    protocolGroup: 'http',
    group: 'Node.js',
    language: 'Node.js',
    variant: 'Request',
    label: 'Node.js - Request',
    monacoLanguage: 'javascript',
    keywords: 'node nodejs js request legacy',
  },
  {
    id: 'node_unirest',
    protocolGroup: 'http',
    group: 'Node.js',
    language: 'Node.js',
    variant: 'Unirest',
    label: 'Node.js - Unirest',
    monacoLanguage: 'javascript',
    keywords: 'node nodejs js unirest',
  },
  {
    id: 'ts_fetch',
    protocolGroup: 'http',
    group: 'TypeScript',
    language: 'TypeScript',
    variant: 'Fetch',
    label: 'TypeScript - Fetch',
    monacoLanguage: 'typescript',
    keywords: 'typescript ts fetch web node',
  },
  {
    id: 'go_native',
    protocolGroup: 'http',
    group: 'Go',
    language: 'Go',
    variant: 'net/http',
    label: 'Go - net/http',
    monacoLanguage: 'go',
    keywords: 'go golang net/http stdlib native',
  },
  {
    id: 'rust_reqwest',
    protocolGroup: 'http',
    group: 'Rust',
    language: 'Rust',
    variant: 'reqwest',
    label: 'Rust - reqwest',
    monacoLanguage: 'rust',
    keywords: 'rust rs reqwest tokio async',
  },
  {
    id: 'php_curl',
    protocolGroup: 'http',
    group: 'PHP',
    language: 'PHP',
    variant: 'cURL',
    label: 'PHP - cURL',
    monacoLanguage: 'php',
    keywords: 'php curl ext-curl',
  },
  {
    id: 'php_guzzle',
    protocolGroup: 'http',
    group: 'PHP',
    language: 'PHP',
    variant: 'Guzzle',
    label: 'PHP - Guzzle',
    monacoLanguage: 'php',
    keywords: 'php guzzle guzzlehttp psr',
  },
  {
    id: 'php_http_request2',
    protocolGroup: 'http',
    group: 'PHP',
    language: 'PHP',
    variant: 'HTTP_Request2',
    label: 'PHP - HTTP_Request2',
    monacoLanguage: 'php',
    keywords: 'php http_request2 pear legacy',
  },
  {
    id: 'php_pecl_http',
    protocolGroup: 'http',
    group: 'PHP',
    language: 'PHP',
    variant: 'pecl_http',
    label: 'PHP - pecl_http',
    monacoLanguage: 'php',
    keywords: 'php pecl_http pecl client request',
  },
  {
    id: 'csharp_httpclient',
    protocolGroup: 'http',
    group: 'C#',
    language: 'C#',
    variant: 'HttpClient',
    label: 'C# - HttpClient',
    monacoLanguage: 'csharp',
    keywords: 'csharp cs dotnet .net httpclient',
  },
  {
    id: 'csharp_restsharp',
    protocolGroup: 'http',
    group: 'C#',
    language: 'C#',
    variant: 'RestSharp',
    label: 'C# - RestSharp',
    monacoLanguage: 'csharp',
    keywords: 'csharp cs dotnet .net restsharp',
  },
  {
    id: 'kotlin_okhttp',
    protocolGroup: 'http',
    group: 'Kotlin',
    language: 'Kotlin',
    variant: 'OkHttp',
    label: 'Kotlin - OkHttp',
    monacoLanguage: 'kotlin',
    keywords: 'kotlin kt jvm android okhttp',
  },
  {
    id: 'swift_urlsession',
    protocolGroup: 'http',
    group: 'Swift',
    language: 'Swift',
    variant: 'URLSession',
    label: 'Swift - URLSession',
    monacoLanguage: 'swift',
    keywords: 'swift ios macos apple urlsession',
  },
  {
    id: 'objc_nsurlsession',
    protocolGroup: 'http',
    group: 'Objective-C',
    language: 'Objective-C',
    variant: 'NSURLSession',
    label: 'Objective-C - NSURLSession',
    monacoLanguage: 'objective-c',
    keywords: 'objective-c objc ios macos apple nsurlsession',
  },
  {
    id: 'ruby_net_http',
    protocolGroup: 'http',
    group: 'Ruby',
    language: 'Ruby',
    variant: 'Net::HTTP',
    label: 'Ruby - Net::HTTP',
    monacoLanguage: 'ruby',
    keywords: 'ruby rb net http stdlib',
  },
  {
    id: 'dart_http',
    protocolGroup: 'http',
    group: 'Dart',
    language: 'Dart',
    variant: 'http',
    label: 'Dart - http',
    monacoLanguage: 'dart',
    keywords: 'dart flutter http',
  },
  {
    id: 'dart_dio',
    protocolGroup: 'http',
    group: 'Dart',
    language: 'Dart',
    variant: 'Dio',
    label: 'Dart - Dio',
    monacoLanguage: 'dart',
    keywords: 'dart flutter dio',
  },
  {
    id: 'c_libcurl',
    protocolGroup: 'http',
    group: 'C',
    language: 'C',
    variant: 'libcurl',
    label: 'C - libcurl',
    monacoLanguage: 'c',
    keywords: 'c libcurl native curl',
  },
  {
    id: 'ocaml_cohttp',
    protocolGroup: 'http',
    group: 'OCaml',
    language: 'OCaml',
    variant: 'Cohttp',
    label: 'OCaml - Cohttp',
    monacoLanguage: 'plaintext',
    keywords: 'ocaml cohttp lwt functional',
  },
  {
    id: 'r_httr',
    protocolGroup: 'http',
    group: 'R',
    language: 'R',
    variant: 'httr',
    label: 'R - httr',
    monacoLanguage: 'r',
    keywords: 'r httr data science',
  },
  {
    id: 'r_rcurl',
    protocolGroup: 'http',
    group: 'R',
    language: 'R',
    variant: 'RCurl',
    label: 'R - RCurl',
    monacoLanguage: 'r',
    keywords: 'r rcurl curl data science',
  },
  {
    id: 'http_raw',
    protocolGroup: 'http',
    group: 'HTTP',
    language: 'HTTP',
    variant: 'Raw',
    label: 'HTTP - Raw',
    monacoLanguage: 'plaintext',
    keywords: 'http raw wire message rfc text',
  },

  // WebSocket (6 targets)
  {
    id: 'ws_websocat',
    protocolGroup: 'websocket',
    group: 'WebSocket',
    language: 'WebSocket',
    variant: 'websocat (CLI)',
    label: 'WebSocket - websocat (CLI)',
    monacoLanguage: 'shell',
    keywords: 'websocket ws wss websocat cli shell terminal',
  },
  {
    id: 'ws_js',
    protocolGroup: 'websocket',
    group: 'JavaScript',
    language: 'JavaScript',
    variant: 'WebSocket',
    label: 'JavaScript - WebSocket',
    monacoLanguage: 'javascript',
    keywords: 'websocket ws javascript js browser',
  },
  {
    id: 'ws_node',
    protocolGroup: 'websocket',
    group: 'Node.js',
    language: 'Node.js',
    variant: 'ws',
    label: 'Node.js - ws',
    monacoLanguage: 'javascript',
    keywords: 'websocket ws node nodejs',
  },
  {
    id: 'ws_python',
    protocolGroup: 'websocket',
    group: 'Python',
    language: 'Python',
    variant: 'websockets',
    label: 'Python - websockets',
    monacoLanguage: 'python',
    keywords: 'websocket ws python py websockets asyncio',
  },
  {
    id: 'ws_go',
    protocolGroup: 'websocket',
    group: 'Go',
    language: 'Go',
    variant: 'gorilla/websocket',
    label: 'Go - gorilla/websocket',
    monacoLanguage: 'go',
    keywords: 'websocket ws go golang gorilla',
  },
  {
    id: 'ws_java',
    protocolGroup: 'websocket',
    group: 'Java',
    language: 'Java',
    variant: 'java.net.http.WebSocket',
    label: 'Java - java.net.http.WebSocket',
    monacoLanguage: 'java',
    keywords: 'websocket ws java jdk httpclient',
  },

  // gRPC (5 targets)
  {
    id: 'grpc_grpcurl',
    protocolGroup: 'grpc',
    group: 'gRPC',
    language: 'gRPC',
    variant: 'grpcurl (CLI)',
    label: 'gRPC - grpcurl (CLI)',
    monacoLanguage: 'shell',
    keywords: 'grpc grpcurl cli shell proto protobuf',
  },
  {
    id: 'grpc_go',
    protocolGroup: 'grpc',
    group: 'Go',
    language: 'Go',
    variant: 'google.golang.org/grpc',
    label: 'Go - google.golang.org/grpc',
    monacoLanguage: 'go',
    keywords: 'grpc go golang protobuf',
  },
  {
    id: 'grpc_python',
    protocolGroup: 'grpc',
    group: 'Python',
    language: 'Python',
    variant: 'grpcio',
    label: 'Python - grpcio',
    monacoLanguage: 'python',
    keywords: 'grpc python py grpcio protobuf',
  },
  {
    id: 'grpc_node',
    protocolGroup: 'grpc',
    group: 'Node.js',
    language: 'Node.js',
    variant: '@grpc/grpc-js',
    label: 'Node.js - @grpc/grpc-js',
    monacoLanguage: 'javascript',
    keywords: 'grpc node nodejs grpc-js protobuf',
  },
  {
    id: 'grpc_java',
    protocolGroup: 'grpc',
    group: 'Java',
    language: 'Java',
    variant: 'grpc-java',
    label: 'Java - grpc-java',
    monacoLanguage: 'java',
    keywords: 'grpc java jvm grpc-java protobuf',
  },
]

const TARGET_BY_ID = new Map<string, CodeSnippetTargetMeta>(
  CODE_SNIPPET_TARGETS.map((item) => [item.id, item]),
)

export function protocolToSnippetGroup(protocol: ProtocolKind): SnippetProtocolGroup {
  if (protocol === 'websocket') return 'websocket'
  if (protocol === 'grpc') return 'grpc'
  return 'http'
}

export function getSnippetTargetsForProtocol(protocol: ProtocolKind): CodeSnippetTargetMeta[] {
  const group = protocolToSnippetGroup(protocol)
  return CODE_SNIPPET_TARGETS.filter((item) => item.protocolGroup === group)
}

export function getDefaultTargetIdForProtocol(protocol: ProtocolKind): string {
  const group = protocolToSnippetGroup(protocol)
  if (group === 'websocket') return 'ws_websocat'
  if (group === 'grpc') return 'grpc_grpcurl'
  return 'curl_bash'
}

export function isValidSnippetTargetId(id: string): boolean {
  return TARGET_BY_ID.has(id)
}

export function isValidSnippetTargetForGroup(
  id: string,
  group: SnippetProtocolGroup,
): boolean {
  const found = TARGET_BY_ID.get(id)
  return Boolean(found && found.protocolGroup === group)
}

export function filterSnippetTargets(
  targets: readonly CodeSnippetTargetMeta[],
  query: string,
): CodeSnippetTargetMeta[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return [...targets]
  const tokens = normalized.split(/\s+/).filter(Boolean)
  return targets.filter((item) => {
    const haystack =
      `${item.label} ${item.language} ${item.variant} ${item.group} ${item.keywords}`.toLowerCase()
    return tokens.every((tok) => haystack.includes(tok))
  })
}

export function indentUnit(indent: CodeSnippetIndent): string {
  if (indent === '4spaces') return '    '
  if (indent === 'tab') return '\t'
  return '  '
}

export function buildSnippetVariableContext(
  project: SimMockProjectEnvelope | null | undefined,
  activeEnvSlug: string | null | undefined,
  secretKeyCache: Record<string, string[]> = {},
  activeApiKey?: string | null,
): SnippetVariableContext {
  const envVars: Record<string, string> = {}
  const globalVars: Record<string, string> = {}
  const interfaceVars: Record<string, string> = {}
  const secretKeys = new Set<string>()
  const catalog = collectWorkspaceVarCatalog(
    project,
    activeEnvSlug,
    secretKeyCache,
    [],
    activeApiKey,
  )
  for (const entry of catalog.envVars) {
    if (entry.isSecret) {
      secretKeys.add(entry.key)
    } else if (typeof entry.valuePreview === 'string') {
      envVars[entry.key] = entry.valuePreview
    }
  }
  for (const entry of catalog.globalVars) {
    if (entry.isSecret) {
      secretKeys.add(entry.name)
      secretKeys.add(`global.${entry.name}`)
    } else if (typeof entry.valuePreview === 'string') {
      globalVars[entry.name] = entry.valuePreview
    }
  }
  for (const entry of catalog.interfaceVars) {
    if (entry.isSecret) {
      secretKeys.add(entry.name)
      secretKeys.add(`interface.${entry.name}`)
    } else if (typeof entry.valuePreview === 'string') {
      interfaceVars[entry.name] = entry.valuePreview
    }
  }
  return { envVars, globalVars, interfaceVars, secretKeys }
}

interface VarTracker {
  masked: boolean
  resolvedCount: number
}

function resolveTemplateVars(
  raw: string,
  varContext: SnippetVariableContext | undefined,
  resolveVariables: boolean,
  tracker: VarTracker,
  depth = 0,
  visiting: ReadonlySet<string> = new Set(),
): string {
  if (!raw || !raw.includes('${')) return raw
  return raw.replace(/\$\{([^{}]+)\}/g, (full, exprRaw: string) => {
    const expr = exprRaw.trim()
    if (!expr) return full
    if (expr.startsWith('secrets.')) {
      tracker.masked = true
      return SECRET_PLACEHOLDER
    }
    if (!expr.startsWith('vars.') || !varContext) {
      return full
    }
    const rest = expr.slice(5).trim()
    if (!rest) return full

    let keyId = rest
    let resolved: string | undefined
    let isSecret = false

    if (rest.startsWith('global.')) {
      const k = rest.slice(7).trim()
      keyId = `global.${k}`
      if (varContext.secretKeys.has(k) || varContext.secretKeys.has(keyId)) {
        isSecret = true
      } else if (Object.prototype.hasOwnProperty.call(varContext.globalVars, k)) {
        resolved = varContext.globalVars[k]
      }
    } else if (rest.startsWith('interface.')) {
      const k = rest.slice(10).trim()
      keyId = `interface.${k}`
      if (varContext.secretKeys.has(k) || varContext.secretKeys.has(keyId)) {
        isSecret = true
      } else if (Object.prototype.hasOwnProperty.call(varContext.interfaceVars, k)) {
        resolved = varContext.interfaceVars[k]
      }
    } else {
      if (varContext.secretKeys.has(rest)) {
        isSecret = true
      } else if (Object.prototype.hasOwnProperty.call(varContext.envVars, rest)) {
        resolved = varContext.envVars[rest]
      } else if (Object.prototype.hasOwnProperty.call(varContext.globalVars, rest)) {
        resolved = varContext.globalVars[rest]
      } else if (Object.prototype.hasOwnProperty.call(varContext.interfaceVars, rest)) {
        resolved = varContext.interfaceVars[rest]
      }
    }

    if (isSecret) {
      tracker.masked = true
      return SECRET_PLACEHOLDER
    }
    if (!resolveVariables || resolved === undefined) {
      return full
    }
    if (depth >= MAX_VAR_DEPTH || visiting.has(keyId)) {
      return full
    }
    tracker.resolvedCount += 1
    if (resolved.includes('${')) {
      const nextVisiting = new Set(visiting)
      nextVisiting.add(keyId)
      return resolveTemplateVars(
        resolved,
        varContext,
        resolveVariables,
        tracker,
        depth + 1,
        nextVisiting,
      )
    }
    return resolved
  })
}

function escapePosixSingle(raw: string): string {
  return `'${raw.replace(/'/g, "'\\''")}'`
}

function escapeCmdDouble(raw: string): string {
  return `"${raw
    .replace(/\r?\n/g, ' ')
    .replace(/\^/g, '^^')
    .replace(/%/g, '%%')
    .replace(/"/g, '\\"')}"`
}

function escapePsSingle(raw: string): string {
  return `'${raw.replace(/'/g, "''")}'`
}

function escapeDoubleQuoted(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
}

function escapeJsString(raw: string): string {
  return JSON.stringify(raw)
}

function escapePhpSingle(raw: string): string {
  return `'${raw.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function escapeSwiftDouble(raw: string): string {
  return `"${raw
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}"`
}

function escapeObjcDouble(raw: string): string {
  return `"${escapeDoubleQuoted(raw)}"`
}

function escapeDartSingle(raw: string): string {
  return `'${raw
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\$/g, '\\$')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}'`
}

function escapeKotlinDouble(raw: string): string {
  return `"${raw
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}"`
}

function escapeRustString(raw: string): string {
  return JSON.stringify(raw)
}

function escapeGoString(raw: string): string {
  return JSON.stringify(raw)
}

function escapeCString(raw: string): string {
  return `"${escapeDoubleQuoted(raw)}"`
}

function escapeRString(raw: string): string {
  return `"${escapeDoubleQuoted(raw)}"`
}

function escapeOcamlString(raw: string): string {
  return `"${escapeDoubleQuoted(raw)}"`
}

function escapeRubyDouble(raw: string): string {
  return `"${raw
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/#\{/g, '\\#{')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}"`
}

function escapeCSharpRegular(raw: string): string {
  return `"${escapeDoubleQuoted(raw)}"`
}

function escapePythonDouble(raw: string): string {
  return `"${escapeDoubleQuoted(raw)}"`
}

function needsSecretMask(raw: string): boolean {
  if (!raw) return false
  if (raw.includes('${secrets.')) return true
  return detectSuspectedPlaintextSecret(raw)
}

function maskSecretRaw(raw: string, tracker: VarTracker): string {
  if (needsSecretMask(raw)) {
    tracker.masked = true
    return SECRET_PLACEHOLDER
  }
  return raw
}

function maskPasswordRaw(raw: string, tracker: VarTracker): string {
  const trimmed = raw.trim()
  if (!trimmed) return raw
  if (trimmed.includes('${secrets.') || trimmed === SECRET_PLACEHOLDER) {
    tracker.masked = true
    return SECRET_PLACEHOLDER
  }
  if (trimmed.includes('${') || trimmed.includes('{{')) {
    return raw
  }
  tracker.masked = true
  return SECRET_PLACEHOLDER
}

function maskHeaderValue(key: string, raw: string, tracker: VarTracker): string {
  if (!SENSITIVE_KEY_RE.test(key)) return raw
  const trimmed = raw.trim()
  if (trimmed.includes('${secrets.')) {
    tracker.masked = true
    const authScheme = trimmed.match(/^(Bearer|Basic|Token|Digest)\s+/i)
    return authScheme ? `${authScheme[1]} ${SECRET_PLACEHOLDER}` : SECRET_PLACEHOLDER
  }
  if (key.trim().toLowerCase() === 'authorization') {
    const schemeMatch = trimmed.match(/^(Bearer|Basic|Token|Digest)\s+(.+)$/i)
    if (schemeMatch) {
      const rest = schemeMatch[2].trim()
      if (needsSecretMask(rest)) {
        tracker.masked = true
        return `${schemeMatch[1]} ${SECRET_PLACEHOLDER}`
      }
      return raw
    }
  }
  if (key.trim().toLowerCase() === 'cookie') {
    let anyMasked = false
    const parts = raw.split(';').map((segment) => {
      const eq = segment.indexOf('=')
      if (eq < 0) return segment
      const name = segment.slice(0, eq)
      const val = segment.slice(eq + 1).trim()
      if (needsSecretMask(val)) {
        anyMasked = true
        return `${name}=${SECRET_PLACEHOLDER}`
      }
      return segment
    })
    if (anyMasked) {
      tracker.masked = true
      return parts.join(';')
    }
    return raw
  }
  return maskSecretRaw(raw, tracker)
}

function replacePathParams(url: string, pathParams: KvRow[]): string {
  const map = new Map<string, string>()
  for (const row of pathParams) {
    if (!row.enabled || !row.key.trim()) continue
    map.set(row.key.trim(), row.value)
  }
  if (map.size === 0) return url
  let out = url.replace(/\{([A-Za-z_][A-Za-z0-9_-]*)\}/g, (match, name: string) => {
    if (!map.has(name)) return match
    return encodeURIComponent(map.get(name) ?? '')
  })
  out = out.replace(
    /(^|\/):([A-Za-z_][A-Za-z0-9_-]*)(?=\/|$|\?|#)/g,
    (match, prefix: string, name: string) => {
      if (!map.has(name)) return match
      return `${prefix}${encodeURIComponent(map.get(name) ?? '')}`
    },
  )
  return out
}

function parseUrlParts(rawUrl: string): ParsedUrlParts {
  const trimmed = rawUrl.trim()
  try {
    const parsed = new URL(trimmed)
    const scheme = parsed.protocol.replace(/:$/, '') || 'http'
    return {
      scheme,
      host: parsed.host,
      hostname: parsed.hostname,
      port: parsed.port,
      pathWithQuery: `${parsed.pathname || '/'}${parsed.search}`,
      pathname: parsed.pathname || '/',
      search: parsed.search,
      isHttps: scheme === 'https' || scheme === 'wss',
    }
  } catch {
    const match = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]+)(\/[^#]*)?/)
    if (match) {
      const scheme = match[1].toLowerCase()
      const host = match[2]
      const rawPath = match[3] || '/'
      const qIdx = rawPath.indexOf('?')
      const pathname = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath
      const search = qIdx >= 0 ? rawPath.slice(qIdx) : ''
      const colonIdx = host.lastIndexOf(':')
      const hasPort = colonIdx > 0 && !host.endsWith(']') && /^\d+$/.test(host.slice(colonIdx + 1))
      return {
        scheme,
        host,
        hostname: hasPort ? host.slice(0, colonIdx) : host,
        port: hasPort ? host.slice(colonIdx + 1) : '',
        pathWithQuery: rawPath,
        pathname: pathname || '/',
        search,
        isHttps: scheme === 'https' || scheme === 'wss',
      }
    }
    const qIdx = trimmed.indexOf('?')
    return {
      scheme: 'http',
      host: '127.0.0.1:9000',
      hostname: '127.0.0.1',
      port: '9000',
      pathWithQuery: trimmed || '/',
      pathname: (qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed) || '/',
      search: qIdx >= 0 ? trimmed.slice(qIdx) : '',
      isHttps: false,
    }
  }
}

function parseUrlencodedPairs(raw: string): NormalizedPair[] {
  const pairs: NormalizedPair[] = []
  for (const segment of raw.split('&')) {
    if (!segment) continue
    const eq = segment.indexOf('=')
    if (eq < 0) {
      pairs.push({ key: decodeFormComponent(segment), value: '' })
    } else {
      pairs.push({
        key: decodeFormComponent(segment.slice(0, eq)),
        value: decodeFormComponent(segment.slice(eq + 1)),
      })
    }
  }
  return pairs
}

function decodeFormComponent(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, '%20'))
  } catch {
    return raw
  }
}

function encodeBase64Safe(raw: string): string {
  try {
    if (typeof btoa === 'function') {
      const bytes = new TextEncoder().encode(raw)
      let bin = ''
      for (let i = 0; i < bytes.length; i += 1) {
        bin += String.fromCharCode(bytes[i])
      }
      return btoa(bin)
    }
  } catch {
    // Fallback below.
  }
  return '<base64>'
}

function buildGraphqlBody(
  query: string,
  variables: string,
  operationName: string,
): string {
  const payload: Record<string, unknown> = { query }
  const rawVars = variables.trim()
  if (rawVars) {
    try {
      const parsed: unknown = JSON.parse(rawVars)
      payload.variables = parsed
    } catch {
      payload.variables = rawVars
    }
  }
  const opName = operationName.trim()
  if (opName) {
    payload.operationName = opName
  }
  return JSON.stringify(payload, null, 2)
}

function parseGrpcEndpoint(rawUrl: string): { endpoint: string; plaintext: boolean } {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return { endpoint: '127.0.0.1:50051', plaintext: true }
  }
  if (/^https:\/\//i.test(trimmed)) {
    return { endpoint: trimmed.replace(/^https:\/\//i, '').replace(/\/+$/, ''), plaintext: false }
  }
  if (/^http:\/\//i.test(trimmed)) {
    return { endpoint: trimmed.replace(/^http:\/\//i, '').replace(/\/+$/, ''), plaintext: true }
  }
  return { endpoint: trimmed.replace(/\/+$/, ''), plaintext: true }
}

function extractBaseName(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || 'file.bin'
}

export function methodDisallowsBody(method: string): boolean {
  const upper = method.toUpperCase()
  return upper === 'GET' || upper === 'HEAD'
}

function methodRequiresBody(method: string): boolean {
  const upper = method.toUpperCase()
  return upper === 'POST' || upper === 'PUT' || upper === 'PATCH'
}

function hasTextBody(req: NormalizedSnippetRequest): boolean {
  return (
    req.bodyMode !== 'none' &&
    req.bodyMode !== 'multipart' &&
    req.bodyMode !== 'urlencoded' &&
    req.bodyMode !== 'binary' &&
    req.bodyText.length > 0
  )
}

function hasMultipartBody(req: NormalizedSnippetRequest): boolean {
  return req.bodyMode === 'multipart' && req.multipartFields.length > 0
}

function hasUrlencodedBody(req: NormalizedSnippetRequest): boolean {
  return req.bodyMode === 'urlencoded' && req.urlencodedPairs.length > 0
}

function hasBinaryBody(req: NormalizedSnippetRequest): boolean {
  return req.bodyMode === 'binary' && req.binaryFilePath.length > 0
}

function encodeUrlencoded(pairs: NormalizedPair[]): string {
  return pairs
    .map((p) => `${encodeURIComponent(p.key)}=${encodeURIComponent(p.value)}`)
    .join('&')
}

export function normalizeSnippetRequest(
  state: SnippetRequestState,
  partialOptions?: Partial<CodeSnippetOptions>,
  varContext?: SnippetVariableContext,
): NormalizedSnippetRequest {
  const opts: CodeSnippetOptions = { ...DEFAULT_CODE_SNIPPET_OPTIONS, ...partialOptions }
  const tracker: VarTracker = { masked: false, resolvedCount: 0 }
  const rv = (val: string): string =>
    resolveTemplateVars(val, varContext, opts.resolveVariables, tracker)

  const protocolGroup = protocolToSnippetGroup(state.protocol)
  const isSse = state.protocol === 'sse'
  const isGraphql = state.protocol === 'graphql'
  const rawUrl = rv(state.url).trim()
  const warningKey = rawUrl ? null : 'api.codeSnippetEmptyUrlHint'

  let url = rawUrl || PLACEHOLDER_URLS[state.protocol]
  if (rawUrl && state.pathParams.length > 0) {
    const resolvedPathParams = state.pathParams.map((row) => ({
      ...row,
      value: rv(row.value),
    }))
    url = replacePathParams(url, resolvedPathParams)
  }

  const extraParams: KvRow[] = state.params
    .filter((r) => r.enabled && r.key.trim().length > 0)
    .map((r) => ({ ...r, key: rv(r.key), value: rv(r.value) }))
  const queryParamsToApply: KvRow[] = [...extraParams]
  if (
    state.auth.kind === 'api_key' &&
    state.auth.api_key_in === 'query' &&
    state.auth.api_key_name.trim()
  ) {
    const apiKeyName = rv(state.auth.api_key_name).trim()
    const apiKeyVal = maskSecretRaw(rv(state.auth.api_key_value), tracker)
    queryParamsToApply.push({
      id: '__snippet_auth_query__',
      key: apiKeyName,
      value: apiKeyVal,
      enabled: true,
    })
  }
  if (protocolGroup !== 'grpc' && queryParamsToApply.length > 0) {
    url = applyQueryParamsToUrl(url, queryParamsToApply)
  }

  const disabledSet = new Set(state.disabledAutoHeaders.map((k) => k.trim().toLowerCase()))
  const customKeys = new Set<string>()
  const headers: NormalizedHeader[] = []
  for (const row of state.headers) {
    if (!row.enabled || !row.key.trim()) continue
    const key = rv(row.key).trim()
    if (!key) continue
    customKeys.add(key.toLowerCase())
    headers.push({
      key,
      value: maskHeaderValue(key, rv(row.value), tracker),
    })
  }

  let basicAuth: { username: string; password: string } | null = null
  if (protocolGroup !== 'grpc') {
    if (state.auth.kind === 'bearer' && state.auth.token.trim() && !customKeys.has('authorization')) {
      const safeToken = maskSecretRaw(rv(state.auth.token).trim(), tracker)
      headers.push({ key: 'Authorization', value: `Bearer ${safeToken}` })
      customKeys.add('authorization')
    } else if (
      state.auth.kind === 'basic' &&
      (state.auth.username || state.auth.password) &&
      !customKeys.has('authorization')
    ) {
      const safeUser = rv(state.auth.username)
      const safePassword = maskPasswordRaw(rv(state.auth.password), tracker)
      basicAuth = { username: safeUser, password: safePassword }
      const encoded =
        safePassword === SECRET_PLACEHOLDER
          ? SECRET_PLACEHOLDER
          : encodeBase64Safe(`${safeUser}:${safePassword}`)
      headers.push({ key: 'Authorization', value: `Basic ${encoded}` })
      customKeys.add('authorization')
    } else if (
      state.auth.kind === 'api_key' &&
      state.auth.api_key_in === 'header' &&
      state.auth.api_key_name.trim()
    ) {
      const keyName = rv(state.auth.api_key_name).trim()
      if (keyName && !customKeys.has(keyName.toLowerCase())) {
        headers.push({
          key: keyName,
          value: maskSecretRaw(rv(state.auth.api_key_value), tracker),
        })
        customKeys.add(keyName.toLowerCase())
      }
    }
  }

  let method = isGraphql ? 'POST' : (state.method || 'GET').toUpperCase()
  if (protocolGroup === 'http' && !method) {
    method = 'GET'
  }
  const disallowBody = protocolGroup === 'http' && methodDisallowsBody(method)

  let bodyMode: RequestBodyMode = isGraphql ? 'json' : disallowBody ? 'none' : state.bodyMode
  let bodyText = ''
  if (!disallowBody) {
    bodyText = isGraphql
      ? buildGraphqlBody(
          rv(state.graphqlQuery),
          rv(state.graphqlVariables),
          rv(state.graphqlOperationName),
        )
      : rv(state.bodyText)
    if (opts.trimBody && bodyMode !== 'none' && bodyMode !== 'multipart' && bodyMode !== 'binary') {
      bodyText = bodyText.trim()
    }
  }

  const multipartFields: NormalizedMultipartField[] =
    bodyMode === 'multipart'
      ? state.multipartFields
          .filter((f) => f.enabled && f.key.trim().length > 0)
          .map((f) => ({
            key: rv(f.key).trim(),
            fieldType: f.field_type === 'file' ? 'file' : 'text',
            value: rv(f.value),
            filePath: rv(f.file_path).trim() || '/path/to/file',
            contentType: rv(f.content_type).trim(),
          }))
      : []

  const urlencodedPairs: NormalizedPair[] =
    bodyMode === 'urlencoded' && bodyText ? parseUrlencodedPairs(bodyText) : []

  const binaryFilePath =
    bodyMode === 'binary' ? rv(state.binaryFilePath).trim() || '/path/to/file.bin' : ''

  let contentType: string | null = null
  const existingCt = headers.find((h) => h.key.toLowerCase() === 'content-type')
  if (existingCt) {
    contentType = existingCt.value
  } else if (bodyMode === 'urlencoded' && urlencodedPairs.length > 0) {
    contentType = 'application/x-www-form-urlencoded'
  } else if (bodyMode === 'binary' && binaryFilePath) {
    contentType = defaultContentTypeForBodyMode('binary', binaryFilePath)
  } else if (bodyMode !== 'none' && bodyMode !== 'multipart' && bodyText.length > 0) {
    contentType = defaultContentTypeForBodyMode(bodyMode)
  }

  if (opts.includeAutoHeaders && protocolGroup === 'http') {
    if (!disabledSet.has('user-agent') && !customKeys.has('user-agent')) {
      headers.push({ key: 'User-Agent', value: 'SimMock/1.0.0' })
      customKeys.add('user-agent')
    }
    if (isSse && !disabledSet.has('accept') && !customKeys.has('accept')) {
      headers.push({ key: 'Accept', value: 'text/event-stream' })
      customKeys.add('accept')
    }
    if (
      !disallowBody &&
      contentType &&
      bodyMode !== 'multipart' &&
      !disabledSet.has('content-type') &&
      !customKeys.has('content-type')
    ) {
      headers.push({ key: 'Content-Type', value: contentType })
      customKeys.add('content-type')
    }
  }

  const grpcInfo = parseGrpcEndpoint(rawUrl)
  const grpcService = rv(state.grpcService).trim() || 'package.Service'
  const grpcMethod = rv(state.grpcMethod).trim() || 'Method'
  const grpcFullMethod = `${grpcService}/${grpcMethod}`
  const grpcMetadata: NormalizedHeader[] = []
  for (const row of state.grpcMetadata) {
    if (!row.enabled || !row.key.trim()) continue
    const key = rv(row.key).trim()
    if (!key) continue
    grpcMetadata.push({
      key,
      value: maskHeaderValue(key, rv(row.value), tracker),
    })
  }
  const resolvedGrpcMsg = rv(state.grpcMessageJson)
  const grpcMessageJson = (opts.trimBody ? resolvedGrpcMsg.trim() : resolvedGrpcMsg) || '{}'
  const resolvedWsMsg = rv(state.wsSendText)
  const wsMessage = opts.trimBody ? resolvedWsMsg.trim() : resolvedWsMsg

  const timeoutMs = Math.max(1000, state.settings.timeout_ms || 30000)
  const timeoutSeconds = Math.max(1, Math.round(timeoutMs / 1000))

  return {
    protocol: state.protocol,
    protocolGroup,
    method,
    url,
    isSse,
    isGraphql,
    headers,
    basicAuth,
    bodyMode,
    bodyText,
    urlencodedPairs,
    multipartFields,
    binaryFilePath,
    contentType,
    insecureTls: Boolean(state.settings.insecure_tls),
    followRedirects: opts.followRedirects && Boolean(state.settings.follow_redirects),
    maxRedirects: Math.max(1, state.settings.max_redirects || 5),
    timeoutMs,
    includeTimeout: opts.includeTimeout,
    timeoutSeconds,
    wsMessage,
    wsFrameType: state.wsFrameType,
    grpcEndpoint: grpcInfo.endpoint,
    grpcPlaintext: grpcInfo.plaintext || Boolean(state.settings.insecure_tls),
    grpcService,
    grpcMethod,
    grpcFullMethod,
    grpcCallType: state.grpcCallType,
    grpcMessageJson,
    grpcMetadata,
    hasMaskedSecrets: tracker.masked,
    resolvedVarCount: tracker.resolvedCount,
    warningKey,
  }
}

function formatLineJoin(lines: string[], opts: CodeSnippetOptions, continuation: string): string {
  if (!opts.multiline) {
    return lines.join(' ')
  }
  const pad = indentUnit(opts.indent)
  return lines
    .map((line, idx) => {
      if (idx === 0) {
        return lines.length > 1 ? `${line} ${continuation}` : line
      }
      const suffix = idx < lines.length - 1 ? ` ${continuation}` : ''
      return `${pad}${line}${suffix}`
    })
    .join('\n')
}

function headersWithoutBasicAuth(req: NormalizedSnippetRequest): NormalizedHeader[] {
  if (!req.basicAuth) return req.headers
  return req.headers.filter((h) => h.key.toLowerCase() !== 'authorization')
}

function headersWithoutContentType(headers: NormalizedHeader[]): NormalizedHeader[] {
  return headers.filter((h) => h.key.toLowerCase() !== 'content-type')
}

function headersForJdk(headers: NormalizedHeader[]): NormalizedHeader[] {
  return headers.filter((h) => !JDK_RESTRICTED_HEADERS.has(h.key.toLowerCase()))
}

// ---------- HTTP / GraphQL / SSE Generators (40 targets) ----------

function genCurlBash(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const parts: string[] = ['curl']
  if (req.isSse) parts[0] += ' -N'
  if (req.followRedirects) parts[0] += ' --location'
  if (req.insecureTls) parts[0] += ' -k'
  if (req.includeTimeout) parts[0] += ` --max-time ${req.timeoutSeconds}`
  parts[0] +=
    req.method === 'HEAD'
      ? ` --head ${escapePosixSingle(req.url)}`
      : ` -X ${req.method} ${escapePosixSingle(req.url)}`

  for (const h of headersWithoutBasicAuth(req)) {
    parts.push(`-H ${escapePosixSingle(`${h.key}: ${h.value}`)}`)
  }
  if (req.basicAuth) {
    parts.push(`-u ${escapePosixSingle(`${req.basicAuth.username}:${req.basicAuth.password}`)}`)
  }
  if (hasMultipartBody(req)) {
    for (const f of req.multipartFields) {
      const mime = f.contentType ? `;type=${f.contentType}` : ''
      const val = f.fieldType === 'file' ? `@${f.filePath}` : f.value
      parts.push(`-F ${escapePosixSingle(`${f.key}=${val}${mime}`)}`)
    }
  } else if (hasUrlencodedBody(req)) {
    for (const p of req.urlencodedPairs) {
      parts.push(`--data-urlencode ${escapePosixSingle(`${p.key}=${p.value}`)}`)
    }
  } else if (hasBinaryBody(req)) {
    parts.push(`--data-binary ${escapePosixSingle(`@${req.binaryFilePath}`)}`)
  } else if (hasTextBody(req)) {
    parts.push(`--data-raw ${escapePosixSingle(req.bodyText)}`)
  }

  return formatLineJoin(parts, opts, '\\')
}

function genCurlCmd(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const parts: string[] = ['curl']
  if (req.isSse) parts[0] += ' -N'
  if (req.followRedirects) parts[0] += ' --location'
  if (req.insecureTls) parts[0] += ' -k'
  if (req.includeTimeout) parts[0] += ` --max-time ${req.timeoutSeconds}`
  parts[0] +=
    req.method === 'HEAD'
      ? ` --head ${escapeCmdDouble(req.url)}`
      : ` -X ${req.method} ${escapeCmdDouble(req.url)}`

  for (const h of headersWithoutBasicAuth(req)) {
    parts.push(`-H ${escapeCmdDouble(`${h.key}: ${h.value}`)}`)
  }
  if (req.basicAuth) {
    parts.push(`-u ${escapeCmdDouble(`${req.basicAuth.username}:${req.basicAuth.password}`)}`)
  }
  if (hasMultipartBody(req)) {
    for (const f of req.multipartFields) {
      const mime = f.contentType ? `;type=${f.contentType}` : ''
      const val = f.fieldType === 'file' ? `@${f.filePath}` : f.value
      parts.push(`-F ${escapeCmdDouble(`${f.key}=${val}${mime}`)}`)
    }
  } else if (hasUrlencodedBody(req)) {
    for (const p of req.urlencodedPairs) {
      parts.push(`--data-urlencode ${escapeCmdDouble(`${p.key}=${p.value}`)}`)
    }
  } else if (hasBinaryBody(req)) {
    parts.push(`--data-binary ${escapeCmdDouble(`@${req.binaryFilePath}`)}`)
  } else if (hasTextBody(req)) {
    parts.push(`--data-raw ${escapeCmdDouble(req.bodyText)}`)
  }

  return formatLineJoin(parts, opts, '^')
}

function genCurlPowerShell(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const parts: string[] = ['curl.exe']
  if (req.isSse) parts[0] += ' -N'
  if (req.followRedirects) parts[0] += ' --location'
  if (req.insecureTls) parts[0] += ' -k'
  if (req.includeTimeout) parts[0] += ` --max-time ${req.timeoutSeconds}`
  parts[0] +=
    req.method === 'HEAD'
      ? ` --head ${escapePsSingle(req.url)}`
      : ` -X ${req.method} ${escapePsSingle(req.url)}`

  for (const h of headersWithoutBasicAuth(req)) {
    parts.push(`-H ${escapePsSingle(`${h.key}: ${h.value}`)}`)
  }
  if (req.basicAuth) {
    parts.push(`-u ${escapePsSingle(`${req.basicAuth.username}:${req.basicAuth.password}`)}`)
  }
  if (hasMultipartBody(req)) {
    for (const f of req.multipartFields) {
      const mime = f.contentType ? `;type=${f.contentType}` : ''
      const val = f.fieldType === 'file' ? `@${f.filePath}` : f.value
      parts.push(`-F ${escapePsSingle(`${f.key}=${val}${mime}`)}`)
    }
  } else if (hasUrlencodedBody(req)) {
    for (const p of req.urlencodedPairs) {
      parts.push(`--data-urlencode ${escapePsSingle(`${p.key}=${p.value}`)}`)
    }
  } else if (hasBinaryBody(req)) {
    parts.push(`--data-binary ${escapePsSingle(`@${req.binaryFilePath}`)}`)
  } else if (hasTextBody(req)) {
    parts.push(`--data-raw ${escapePsSingle(req.bodyText)}`)
  }

  return formatLineJoin(parts, opts, '`')
}

function genHttpie(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const flags: string[] = ['http']
  if (req.isSse) flags.push('--stream')
  if (req.followRedirects) flags.push('--follow')
  if (req.insecureTls) flags.push('--verify=no')
  if (req.includeTimeout) flags.push(`--timeout=${req.timeoutSeconds}`)
  if (hasUrlencodedBody(req) || hasMultipartBody(req)) flags.push('--form')
  if (req.basicAuth) {
    flags.push(`--auth ${escapePosixSingle(`${req.basicAuth.username}:${req.basicAuth.password}`)}`)
  }
  flags.push(req.method)
  flags.push(escapePosixSingle(req.url))

  const parts: string[] = [flags.join(' ')]
  for (const h of headersWithoutBasicAuth(req)) {
    parts.push(escapePosixSingle(`${h.key}:${h.value}`))
  }
  if (hasMultipartBody(req)) {
    for (const f of req.multipartFields) {
      parts.push(
        escapePosixSingle(f.fieldType === 'file' ? `${f.key}@${f.filePath}` : `${f.key}=${f.value}`),
      )
    }
  } else if (hasUrlencodedBody(req)) {
    for (const p of req.urlencodedPairs) {
      parts.push(escapePosixSingle(`${p.key}=${p.value}`))
    }
  } else if (hasBinaryBody(req)) {
    parts.push(`< ${escapePosixSingle(req.binaryFilePath)}`)
  } else if (hasTextBody(req)) {
    parts.push(`<<< ${escapePosixSingle(req.bodyText)}`)
  }

  return formatLineJoin(parts, opts, '\\')
}

function genWget(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const parts: string[] = [`wget --quiet -O - --method=${req.method}`]
  if (!req.followRedirects) parts.push('--max-redirect=0')
  if (req.insecureTls) parts.push('--no-check-certificate')
  if (req.includeTimeout) parts.push(`--timeout=${req.timeoutSeconds}`)
  for (const h of req.headers) {
    parts.push(`--header=${escapePosixSingle(`${h.key}: ${h.value}`)}`)
  }
  if (hasBinaryBody(req)) {
    parts.push(`--body-file=${escapePosixSingle(req.binaryFilePath)}`)
  } else if (hasUrlencodedBody(req)) {
    parts.push(`--body-data=${escapePosixSingle(encodeUrlencoded(req.urlencodedPairs))}`)
  } else if (hasTextBody(req)) {
    parts.push(`--body-data=${escapePosixSingle(req.bodyText)}`)
  }
  parts.push(escapePosixSingle(req.url))
  return formatLineJoin(parts, opts, '\\')
}

function genPowerShellRestMethod(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = []
  if (req.headers.length > 0) {
    lines.push('$headers = @{')
    for (const h of req.headers) {
      lines.push(`${pad}${escapePsSingle(h.key)} = ${escapePsSingle(h.value)}`)
    }
    lines.push('}')
  }
  const cmdArgs: string[] = [`Invoke-RestMethod -Uri ${escapePsSingle(req.url)} -Method ${req.method}`]
  if (req.headers.length > 0) cmdArgs.push('-Headers $headers')
  if (req.includeTimeout) cmdArgs.push(`-TimeoutSec ${req.timeoutSeconds}`)
  if (!req.followRedirects) cmdArgs.push('-MaximumRedirection 0')
  if (req.insecureTls) cmdArgs.push('-SkipCertificateCheck')
  if (hasMultipartBody(req)) {
    lines.push('$form = @{')
    for (const f of req.multipartFields) {
      const val =
        f.fieldType === 'file' ? `Get-Item -Path ${escapePsSingle(f.filePath)}` : escapePsSingle(f.value)
      lines.push(`${pad}${escapePsSingle(f.key)} = ${val}`)
    }
    lines.push('}')
    cmdArgs.push('-Form $form')
  } else if (hasUrlencodedBody(req)) {
    lines.push('$body = @{')
    for (const p of req.urlencodedPairs) {
      lines.push(`${pad}${escapePsSingle(p.key)} = ${escapePsSingle(p.value)}`)
    }
    lines.push('}')
    cmdArgs.push('-Body $body')
  } else if (hasBinaryBody(req)) {
    cmdArgs.push(`-InFile ${escapePsSingle(req.binaryFilePath)}`)
  } else if (hasTextBody(req)) {
    lines.push(`$body = ${escapePsSingle(req.bodyText)}`)
    cmdArgs.push('-Body $body')
  }
  lines.push(`$response = ${formatLineJoin(cmdArgs, opts, '`')}`)
  lines.push('$response')
  return lines.join('\n')
}

function genPythonRequests(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = ['import requests', '']
  lines.push(`url = ${escapePythonDouble(req.url)}`)
  const headers = headersWithoutBasicAuth(req)
  if (headers.length > 0) {
    lines.push('headers = {')
    for (const h of headers) {
      lines.push(`${pad}${escapePythonDouble(h.key)}: ${escapePythonDouble(h.value)},`)
    }
    lines.push('}')
  }
  const callArgs: string[] = [escapePythonDouble(req.method), 'url']
  if (headers.length > 0) callArgs.push('headers=headers')
  if (req.basicAuth) {
    callArgs.push(
      `auth=(${escapePythonDouble(req.basicAuth.username)}, ${escapePythonDouble(req.basicAuth.password)})`,
    )
  }
  if (hasMultipartBody(req)) {
    const textFields = req.multipartFields.filter((f) => f.fieldType === 'text')
    const fileFields = req.multipartFields.filter((f) => f.fieldType === 'file')
    if (textFields.length > 0) {
      lines.push('data = {')
      for (const f of textFields) {
        lines.push(`${pad}${escapePythonDouble(f.key)}: ${escapePythonDouble(f.value)},`)
      }
      lines.push('}')
      callArgs.push('data=data')
    }
    if (fileFields.length > 0) {
      lines.push('files = [')
      for (const f of fileFields) {
        const mime = f.contentType || 'application/octet-stream'
        lines.push(
          `${pad}(${escapePythonDouble(f.key)}, (${escapePythonDouble(extractBaseName(f.filePath))}, open(${escapePythonDouble(f.filePath)}, "rb"), ${escapePythonDouble(mime)})),`,
        )
      }
      lines.push(']')
      callArgs.push('files=files')
    }
  } else if (hasUrlencodedBody(req)) {
    lines.push('payload = {')
    for (const p of req.urlencodedPairs) {
      lines.push(`${pad}${escapePythonDouble(p.key)}: ${escapePythonDouble(p.value)},`)
    }
    lines.push('}')
    callArgs.push('data=payload')
  } else if (hasBinaryBody(req)) {
    lines.push(`with open(${escapePythonDouble(req.binaryFilePath)}, "rb") as f:`)
    lines.push(`${pad}payload = f.read()`)
    callArgs.push('data=payload')
  } else if (hasTextBody(req)) {
    lines.push(`payload = ${escapePythonDouble(req.bodyText)}`)
    callArgs.push('data=payload.encode("utf-8")')
  }
  if (req.isSse) callArgs.push('stream=True')
  if (!req.followRedirects) callArgs.push('allow_redirects=False')
  if (req.insecureTls) callArgs.push('verify=False')
  if (req.includeTimeout) callArgs.push(`timeout=${req.timeoutSeconds}`)

  lines.push('')
  if (opts.multiline) {
    lines.push('response = requests.request(')
    for (const arg of callArgs) {
      lines.push(`${pad}${arg},`)
    }
    lines.push(')')
  } else {
    lines.push(`response = requests.request(${callArgs.join(', ')})`)
  }
  lines.push(
    req.isSse
      ? 'for line in response.iter_lines(decode_unicode=True):\n    if line:\n        print(line)'
      : 'print(response.status_code, response.text)',
  )
  return lines.join('\n')
}

function genPythonHttpx(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = ['import httpx', '']
  lines.push(`url = ${escapePythonDouble(req.url)}`)
  const headers = headersWithoutBasicAuth(req)
  if (headers.length > 0) {
    lines.push('headers = {')
    for (const h of headers) {
      lines.push(`${pad}${escapePythonDouble(h.key)}: ${escapePythonDouble(h.value)},`)
    }
    lines.push('}')
  }
  const clientArgs: string[] = []
  clientArgs.push(`follow_redirects=${req.followRedirects ? 'True' : 'False'}`)
  if (req.insecureTls) clientArgs.push('verify=False')
  if (req.includeTimeout) clientArgs.push(`timeout=${req.timeoutSeconds}.0`)

  const reqArgs: string[] = [escapePythonDouble(req.method), 'url']
  if (headers.length > 0) reqArgs.push('headers=headers')
  if (req.basicAuth) {
    reqArgs.push(
      `auth=(${escapePythonDouble(req.basicAuth.username)}, ${escapePythonDouble(req.basicAuth.password)})`,
    )
  }
  if (hasMultipartBody(req)) {
    const textFields = req.multipartFields.filter((f) => f.fieldType === 'text')
    const fileFields = req.multipartFields.filter((f) => f.fieldType === 'file')
    if (textFields.length > 0) {
      lines.push('data = {')
      for (const f of textFields) {
        lines.push(`${pad}${escapePythonDouble(f.key)}: ${escapePythonDouble(f.value)},`)
      }
      lines.push('}')
      reqArgs.push('data=data')
    }
    if (fileFields.length > 0) {
      lines.push('files = [')
      for (const f of fileFields) {
        const mime = f.contentType || 'application/octet-stream'
        lines.push(
          `${pad}(${escapePythonDouble(f.key)}, (${escapePythonDouble(extractBaseName(f.filePath))}, open(${escapePythonDouble(f.filePath)}, "rb"), ${escapePythonDouble(mime)})),`,
        )
      }
      lines.push(']')
      reqArgs.push('files=files')
    }
  } else if (hasUrlencodedBody(req)) {
    lines.push('payload = {')
    for (const p of req.urlencodedPairs) {
      lines.push(`${pad}${escapePythonDouble(p.key)}: ${escapePythonDouble(p.value)},`)
    }
    lines.push('}')
    reqArgs.push('data=payload')
  } else if (hasBinaryBody(req)) {
    lines.push(`with open(${escapePythonDouble(req.binaryFilePath)}, "rb") as f:`)
    lines.push(`${pad}payload = f.read()`)
    reqArgs.push('content=payload')
  } else if (hasTextBody(req)) {
    lines.push(`payload = ${escapePythonDouble(req.bodyText)}`)
    reqArgs.push('content=payload.encode("utf-8")')
  }

  lines.push('')
  lines.push(`with httpx.Client(${clientArgs.join(', ')}) as client:`)
  lines.push(`${pad}response = client.request(${reqArgs.join(', ')})`)
  lines.push(`${pad}print(response.status_code, response.text)`)
  return lines.join('\n')
}

function genPythonHttpClient(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const parts = parseUrlParts(req.url)
  const connClass = parts.isHttps ? 'HTTPSConnection' : 'HTTPConnection'
  const lines: string[] = ['import http.client']
  if (parts.isHttps && req.insecureTls) lines.push('import ssl')
  if (hasUrlencodedBody(req)) lines.push('from urllib.parse import urlencode')
  if (hasMultipartBody(req)) lines.push('import mimetypes')
  lines.push('')
  const connArgs: string[] = [escapePythonDouble(parts.host)]
  if (req.includeTimeout) connArgs.push(`timeout=${req.timeoutSeconds}`)
  if (parts.isHttps && req.insecureTls) connArgs.push('context=ssl._create_unverified_context()')
  lines.push(`conn = http.client.${connClass}(${connArgs.join(', ')})`)

  const headers = hasMultipartBody(req) ? headersWithoutContentType(req.headers) : req.headers
  if (headers.length > 0) {
    lines.push('headers = {')
    for (const h of headers) {
      lines.push(`${pad}${escapePythonDouble(h.key)}: ${escapePythonDouble(h.value)},`)
    }
    lines.push('}')
  } else {
    lines.push('headers = {}')
  }

  if (hasMultipartBody(req)) {
    const boundary = '----SimMockFormBoundary'
    lines.push(`boundary = ${escapePythonDouble(boundary)}`)
    lines.push('chunks = []')
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        const baseName = extractBaseName(f.filePath)
        lines.push(`with open(${escapePythonDouble(f.filePath)}, "rb") as f:`)
        lines.push(`${pad}file_bytes = f.read()`)
        lines.push(
          `chunks.append((f"--{boundary}\\r\\nContent-Disposition: form-data; name=\\"${escapeDoubleQuoted(f.key)}\\"; filename=\\"${escapeDoubleQuoted(baseName)}\\"\\r\\nContent-Type: ${escapeDoubleQuoted(mime)}\\r\\n\\r\\n").encode("utf-8") + file_bytes + b"\\r\\n")`,
        )
      } else {
        lines.push(
          `chunks.append((f"--{boundary}\\r\\nContent-Disposition: form-data; name=\\"${escapeDoubleQuoted(f.key)}\\"\\r\\n\\r\\n" + ${escapePythonDouble(f.value)} + "\\r\\n").encode("utf-8"))`,
        )
      }
    }
    lines.push('chunks.append(f"--{boundary}--\\r\\n".encode("utf-8"))')
    lines.push('payload = b"".join(chunks)')
    lines.push('headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"')
  } else if (hasUrlencodedBody(req)) {
    lines.push('payload = urlencode([')
    for (const p of req.urlencodedPairs) {
      lines.push(`${pad}(${escapePythonDouble(p.key)}, ${escapePythonDouble(p.value)}),`)
    }
    lines.push(']).encode("utf-8")')
  } else if (hasBinaryBody(req)) {
    lines.push(`with open(${escapePythonDouble(req.binaryFilePath)}, "rb") as f:`)
    lines.push(`${pad}payload = f.read()`)
  } else if (hasTextBody(req)) {
    lines.push(`payload = ${escapePythonDouble(req.bodyText)}.encode("utf-8")`)
  } else {
    lines.push('payload = None')
  }

  lines.push(
    `conn.request(${escapePythonDouble(req.method)}, ${escapePythonDouble(parts.pathWithQuery)}, body=payload, headers=headers)`,
  )
  lines.push('res = conn.getresponse()')
  lines.push('print(res.status, res.read().decode("utf-8", errors="replace"))')
  lines.push('conn.close()')
  return lines.join('\n')
}

function genJavaOkHttp(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    'import okhttp3.*;',
    ...(req.includeTimeout ? ['import java.util.concurrent.TimeUnit;'] : []),
    '',
  ]
  if (req.includeTimeout || !req.followRedirects) {
    lines.push('OkHttpClient client = new OkHttpClient.Builder()')
    if (req.includeTimeout) {
      lines.push(`${pad}.connectTimeout(${req.timeoutSeconds}, TimeUnit.SECONDS)`)
      lines.push(`${pad}.readTimeout(${req.timeoutSeconds}, TimeUnit.SECONDS)`)
    }
    if (!req.followRedirects) {
      lines.push(`${pad}.followRedirects(false)`)
    }
    lines.push(`${pad}.build();`)
  } else {
    lines.push('OkHttpClient client = new OkHttpClient();')
  }

  let bodyExpr = methodRequiresBody(req.method) ? 'RequestBody.create(new byte[0], null)' : 'null'
  if (hasMultipartBody(req)) {
    lines.push('RequestBody body = new MultipartBody.Builder()')
    lines.push(`${pad}.setType(MultipartBody.FORM)`)
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        lines.push(
          `${pad}.addFormDataPart("${escapeDoubleQuoted(f.key)}", "${escapeDoubleQuoted(extractBaseName(f.filePath))}", RequestBody.create(new java.io.File("${escapeDoubleQuoted(f.filePath)}"), MediaType.parse("${escapeDoubleQuoted(mime)}")))`,
        )
      } else {
        lines.push(
          `${pad}.addFormDataPart("${escapeDoubleQuoted(f.key)}", "${escapeDoubleQuoted(f.value)}")`,
        )
      }
    }
    lines.push(`${pad}.build();`)
    bodyExpr = 'body'
  } else if (hasUrlencodedBody(req)) {
    lines.push('FormBody.Builder formBuilder = new FormBody.Builder();')
    for (const p of req.urlencodedPairs) {
      lines.push(
        `formBuilder.add("${escapeDoubleQuoted(p.key)}", "${escapeDoubleQuoted(p.value)}");`,
      )
    }
    lines.push('RequestBody body = formBuilder.build();')
    bodyExpr = 'body'
  } else if (hasBinaryBody(req)) {
    const mime = req.contentType || 'application/octet-stream'
    lines.push(
      `RequestBody body = RequestBody.create(new java.io.File("${escapeDoubleQuoted(req.binaryFilePath)}"), MediaType.parse("${escapeDoubleQuoted(mime)}"));`,
    )
    bodyExpr = 'body'
  } else if (hasTextBody(req)) {
    const mime = req.contentType || 'text/plain'
    lines.push(`MediaType mediaType = MediaType.parse("${escapeDoubleQuoted(mime)}");`)
    lines.push(`RequestBody body = RequestBody.create("${escapeDoubleQuoted(req.bodyText)}", mediaType);`)
    bodyExpr = 'body'
  }

  lines.push('Request request = new Request.Builder()')
  lines.push(`${pad}.url("${escapeDoubleQuoted(req.url)}")`)
  lines.push(`${pad}.method("${req.method}", ${bodyExpr})`)
  for (const h of req.headers) {
    lines.push(`${pad}.addHeader("${escapeDoubleQuoted(h.key)}", "${escapeDoubleQuoted(h.value)}")`)
  }
  lines.push(`${pad}.build();`)
  lines.push('try (Response response = client.newCall(request).execute()) {')
  lines.push(`${pad}System.out.println(response.code());`)
  lines.push(`${pad}System.out.println(response.body() != null ? response.body().string() : "");`)
  lines.push('}')
  return lines.join('\n')
}

function genJavaHttpClient(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const jdkHeaders = hasMultipartBody(req)
    ? headersWithoutContentType(headersForJdk(req.headers))
    : headersForJdk(req.headers)
  const lines: string[] = [
    ...(hasMultipartBody(req)
      ? [
          'import java.io.ByteArrayOutputStream;',
          'import java.nio.charset.StandardCharsets;',
          'import java.nio.file.Files;',
          'import java.nio.file.Path;',
        ]
      : []),
    ...(hasBinaryBody(req) ? ['import java.nio.file.Path;'] : []),
    'import java.net.URI;',
    'import java.net.http.HttpClient;',
    'import java.net.http.HttpRequest;',
    'import java.net.http.HttpResponse;',
    ...(req.includeTimeout ? ['import java.time.Duration;'] : []),
    '',
    'public class Main {',
    `${pad}public static void main(String[] args) throws Exception {`,
    `${pad}${pad}HttpClient client = HttpClient.newBuilder()`,
    `${pad}${pad}${pad}.followRedirects(HttpClient.Redirect.${req.followRedirects ? 'NORMAL' : 'NEVER'})`,
    ...(req.includeTimeout
      ? [`${pad}${pad}${pad}.connectTimeout(Duration.ofSeconds(${req.timeoutSeconds}))`]
      : []),
    `${pad}${pad}${pad}.build();`,
    '',
  ]

  let publisher = 'HttpRequest.BodyPublishers.noBody()'
  if (hasMultipartBody(req)) {
    const boundary = '----SimMockFormBoundary'
    lines.push(`${pad}${pad}String boundary = "${boundary}";`)
    lines.push(`${pad}${pad}ByteArrayOutputStream baos = new ByteArrayOutputStream();`)
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        const baseName = extractBaseName(f.filePath)
        lines.push(
          `${pad}${pad}baos.write(("--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"${escapeDoubleQuoted(f.key)}\\"; filename=\\"${escapeDoubleQuoted(baseName)}\\"\\r\\nContent-Type: ${escapeDoubleQuoted(mime)}\\r\\n\\r\\n").getBytes(StandardCharsets.UTF_8));`,
        )
        lines.push(`${pad}${pad}baos.write(Files.readAllBytes(Path.of("${escapeDoubleQuoted(f.filePath)}")));`)
        lines.push(`${pad}${pad}baos.write("\\r\\n".getBytes(StandardCharsets.UTF_8));`)
      } else {
        lines.push(
          `${pad}${pad}baos.write(("--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"${escapeDoubleQuoted(f.key)}\\"\\r\\n\\r\\n${escapeDoubleQuoted(f.value)}\\r\\n").getBytes(StandardCharsets.UTF_8));`,
        )
      }
    }
    lines.push(`${pad}${pad}baos.write(("--" + boundary + "--\\r\\n").getBytes(StandardCharsets.UTF_8));`)
    publisher = 'HttpRequest.BodyPublishers.ofByteArray(baos.toByteArray())'
  } else if (hasBinaryBody(req)) {
    publisher = `HttpRequest.BodyPublishers.ofFile(Path.of("${escapeDoubleQuoted(req.binaryFilePath)}"))`
  } else if (hasUrlencodedBody(req)) {
    publisher = `HttpRequest.BodyPublishers.ofString("${escapeDoubleQuoted(encodeUrlencoded(req.urlencodedPairs))}")`
  } else if (hasTextBody(req)) {
    publisher = `HttpRequest.BodyPublishers.ofString("${escapeDoubleQuoted(req.bodyText)}")`
  }

  lines.push(`${pad}${pad}HttpRequest request = HttpRequest.newBuilder()`)
  lines.push(`${pad}${pad}${pad}.uri(URI.create("${escapeDoubleQuoted(req.url)}"))`)
  if (req.includeTimeout) {
    lines.push(`${pad}${pad}${pad}.timeout(Duration.ofSeconds(${req.timeoutSeconds}))`)
  }
  for (const h of jdkHeaders) {
    lines.push(`${pad}${pad}${pad}.header("${escapeDoubleQuoted(h.key)}", "${escapeDoubleQuoted(h.value)}")`)
  }
  if (hasMultipartBody(req)) {
    lines.push(`${pad}${pad}${pad}.header("Content-Type", "multipart/form-data; boundary=" + boundary)`)
  }
  lines.push(`${pad}${pad}${pad}.method("${req.method}", ${publisher})`)
  lines.push(`${pad}${pad}${pad}.build();`)
  lines.push('')
  lines.push(
    `${pad}${pad}HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());`,
  )
  lines.push(`${pad}${pad}System.out.println(response.statusCode());`)
  lines.push(`${pad}${pad}System.out.println(response.body());`)
  lines.push(`${pad}}`)
  lines.push('}')
  return lines.join('\n')
}

function genJavaUnirest(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const methodCap = req.method.toLowerCase()
  const known = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']
  const starter = known.includes(methodCap)
    ? `Unirest.${methodCap}("${escapeDoubleQuoted(req.url)}")`
    : `Unirest.request("${req.method}", "${escapeDoubleQuoted(req.url)}")`
  const lines: string[] = [
    'import kong.unirest.HttpResponse;',
    'import kong.unirest.Unirest;',
    '',
    `HttpResponse<String> response = ${starter}`,
  ]
  for (const h of req.headers) {
    lines.push(`${pad}.header("${escapeDoubleQuoted(h.key)}", "${escapeDoubleQuoted(h.value)}")`)
  }
  if (req.includeTimeout) {
    lines.push(`${pad}.socketTimeout(${req.timeoutMs})`)
  }
  if (hasMultipartBody(req)) {
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        lines.push(`${pad}.field("${escapeDoubleQuoted(f.key)}", new java.io.File("${escapeDoubleQuoted(f.filePath)}"))`)
      } else {
        lines.push(`${pad}.field("${escapeDoubleQuoted(f.key)}", "${escapeDoubleQuoted(f.value)}")`)
      }
    }
  } else if (hasUrlencodedBody(req)) {
    for (const p of req.urlencodedPairs) {
      lines.push(`${pad}.field("${escapeDoubleQuoted(p.key)}", "${escapeDoubleQuoted(p.value)}")`)
    }
  } else if (hasBinaryBody(req)) {
    lines.push(`${pad}.body(new java.io.File("${escapeDoubleQuoted(req.binaryFilePath)}"))`)
  } else if (hasTextBody(req)) {
    lines.push(`${pad}.body("${escapeDoubleQuoted(req.bodyText)}")`)
  }
  lines.push(`${pad}.asString();`)
  lines.push('System.out.println(response.getStatus());')
  lines.push('System.out.println(response.getBody());')
  return lines.join('\n')
}

function genJsFetchBody(
  req: NormalizedSnippetRequest,
  opts: CodeSnippetOptions,
  typed: boolean,
  isNode: boolean,
): string {
  const pad = indentUnit(opts.indent)
  const needsFs =
    isNode &&
    (hasBinaryBody(req) || (hasMultipartBody(req) && req.multipartFields.some((f) => f.fieldType === 'file')))
  const lines: string[] = []
  if (needsFs) {
    lines.push("import { readFileSync } from 'node:fs'")
    lines.push('')
  }
  if (hasMultipartBody(req)) {
    lines.push('const formData = new FormData()')
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        const baseName = extractBaseName(f.filePath)
        lines.push(
          isNode
            ? `formData.append(${escapeJsString(f.key)}, new Blob([readFileSync(${escapeJsString(f.filePath)})], { type: ${escapeJsString(mime)} }), ${escapeJsString(baseName)})`
            : `formData.append(${escapeJsString(f.key)}, new Blob([], { type: ${escapeJsString(mime)} }), ${escapeJsString(baseName)}) // attach ${f.filePath}`,
        )
      } else {
        lines.push(`formData.append(${escapeJsString(f.key)}, ${escapeJsString(f.value)})`)
      }
    }
    lines.push('')
  } else if (hasUrlencodedBody(req)) {
    lines.push('const body = new URLSearchParams()')
    for (const p of req.urlencodedPairs) {
      lines.push(`body.append(${escapeJsString(p.key)}, ${escapeJsString(p.value)})`)
    }
    lines.push('')
  }

  const hdrs = hasMultipartBody(req) ? headersWithoutContentType(req.headers) : req.headers
  lines.push(typed ? 'const headers: Record<string, string> = {' : 'const headers = {')
  for (const h of hdrs) {
    lines.push(`${pad}${escapeJsString(h.key)}: ${escapeJsString(h.value)},`)
  }
  lines.push('}')
  lines.push('')
  lines.push(typed ? 'const options: RequestInit = {' : 'const options = {')
  lines.push(`${pad}method: ${escapeJsString(req.method)},`)
  lines.push(`${pad}headers,`)
  lines.push(`${pad}redirect: ${req.followRedirects ? "'follow'" : "'manual'"},`)
  if (req.includeTimeout) {
    lines.push(`${pad}signal: AbortSignal.timeout(${req.timeoutMs}),`)
  }
  if (!methodDisallowsBody(req.method)) {
    if (hasMultipartBody(req)) {
      lines.push(`${pad}body: formData,`)
    } else if (hasUrlencodedBody(req)) {
      lines.push(`${pad}body,`)
    } else if (hasBinaryBody(req)) {
      lines.push(
        isNode
          ? `${pad}body: readFileSync(${escapeJsString(req.binaryFilePath)}),`
          : `${pad}body: new Uint8Array(), // select file: ${req.binaryFilePath}`,
      )
    } else if (hasTextBody(req)) {
      lines.push(`${pad}body: ${escapeJsString(req.bodyText)},`)
    }
  }
  lines.push('}')
  lines.push('')
  lines.push(`const response = await fetch(${escapeJsString(req.url)}, options)`)
  lines.push('const text = await response.text()')
  lines.push('console.log(response.status, text)')
  return lines.join('\n')
}

function genJsJquery(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = []
  if (hasMultipartBody(req)) {
    lines.push('const form = new FormData()')
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        lines.push(`form.append(${escapeJsString(f.key)}, new Blob([]), ${escapeJsString(extractBaseName(f.filePath))})`)
      } else {
        lines.push(`form.append(${escapeJsString(f.key)}, ${escapeJsString(f.value)})`)
      }
    }
    lines.push('')
  }
  lines.push('const settings = {')
  lines.push(`${pad}url: ${escapeJsString(req.url)},`)
  lines.push(`${pad}method: ${escapeJsString(req.method)},`)
  if (req.includeTimeout) lines.push(`${pad}timeout: ${req.timeoutMs},`)
  if (req.headers.length > 0) {
    lines.push(`${pad}headers: {`)
    for (const h of req.headers) {
      lines.push(`${pad}${pad}${escapeJsString(h.key)}: ${escapeJsString(h.value)},`)
    }
    lines.push(`${pad}},`)
  }
  if (hasMultipartBody(req)) {
    lines.push(`${pad}processData: false,`)
    lines.push(`${pad}contentType: false,`)
    lines.push(`${pad}data: form,`)
  } else if (hasUrlencodedBody(req)) {
    lines.push(`${pad}data: ${escapeJsString(encodeUrlencoded(req.urlencodedPairs))},`)
  } else if (hasTextBody(req)) {
    lines.push(`${pad}data: ${escapeJsString(req.bodyText)},`)
  }
  lines.push('}')
  lines.push('$.ajax(settings).done((response) => {')
  lines.push(`${pad}console.log(response)`)
  lines.push('})')
  return lines.join('\n')
}

function genJsXhr(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    'const xhr = new XMLHttpRequest()',
    `xhr.open(${escapeJsString(req.method)}, ${escapeJsString(req.url)}, true)`,
  ]
  if (req.includeTimeout) lines.push(`xhr.timeout = ${req.timeoutMs}`)
  for (const h of req.headers) {
    lines.push(`xhr.setRequestHeader(${escapeJsString(h.key)}, ${escapeJsString(h.value)})`)
  }
  lines.push('xhr.onreadystatechange = () => {')
  lines.push(`${pad}if (xhr.readyState === XMLHttpRequest.DONE) {`)
  lines.push(`${pad}${pad}console.log(xhr.status, xhr.responseText)`)
  lines.push(`${pad}}`)
  lines.push('}')
  if (hasMultipartBody(req)) {
    lines.push('const formData = new FormData()')
    for (const f of req.multipartFields) {
      lines.push(
        `formData.append(${escapeJsString(f.key)}, ${escapeJsString(f.fieldType === 'file' ? f.filePath : f.value)})`,
      )
    }
    lines.push('xhr.send(formData)')
  } else if (hasUrlencodedBody(req)) {
    lines.push(`xhr.send(${escapeJsString(encodeUrlencoded(req.urlencodedPairs))})`)
  } else if (hasTextBody(req)) {
    lines.push(`xhr.send(${escapeJsString(req.bodyText)})`)
  } else {
    lines.push('xhr.send()')
  }
  return lines.join('\n')
}

function genNodeAxios(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const hasMpFile = hasMultipartBody(req) && req.multipartFields.some((f) => f.fieldType === 'file')
  const lines: string[] = ["import axios from 'axios'"]
  if (req.insecureTls) lines.push("import https from 'node:https'")
  if (hasBinaryBody(req) || hasMpFile) lines.push("import { readFileSync } from 'node:fs'")
  lines.push('')
  if (hasMultipartBody(req)) {
    lines.push('const formData = new FormData()')
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        lines.push(
          `formData.append(${escapeJsString(f.key)}, new Blob([readFileSync(${escapeJsString(f.filePath)})], { type: ${escapeJsString(mime)} }), ${escapeJsString(extractBaseName(f.filePath))})`,
        )
      } else {
        lines.push(`formData.append(${escapeJsString(f.key)}, ${escapeJsString(f.value)})`)
      }
    }
    lines.push('')
  }
  lines.push('const response = await axios.request({')
  lines.push(`${pad}method: ${escapeJsString(req.method)},`)
  lines.push(`${pad}url: ${escapeJsString(req.url)},`)
  const hdrs = hasMultipartBody(req) ? headersWithoutContentType(req.headers) : req.headers
  if (hdrs.length > 0) {
    lines.push(`${pad}headers: {`)
    for (const h of hdrs) {
      lines.push(`${pad}${pad}${escapeJsString(h.key)}: ${escapeJsString(h.value)},`)
    }
    lines.push(`${pad}},`)
  }
  if (req.includeTimeout) lines.push(`${pad}timeout: ${req.timeoutMs},`)
  if (!req.followRedirects) lines.push(`${pad}maxRedirects: 0,`)
  if (req.insecureTls) lines.push(`${pad}httpsAgent: new https.Agent({ rejectUnauthorized: false }),`)
  if (hasMultipartBody(req)) {
    lines.push(`${pad}data: formData,`)
  } else if (hasUrlencodedBody(req)) {
    lines.push(
      `${pad}data: new URLSearchParams(${JSON.stringify(req.urlencodedPairs.map((p) => [p.key, p.value]))}),`,
    )
  } else if (hasBinaryBody(req)) {
    lines.push(`${pad}data: readFileSync(${escapeJsString(req.binaryFilePath)}),`)
  } else if (hasTextBody(req)) {
    lines.push(`${pad}data: ${escapeJsString(req.bodyText)},`)
  }
  lines.push('})')
  lines.push('console.log(response.status, response.data)')
  return lines.join('\n')
}

function genNodeNative(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const parts = parseUrlParts(req.url)
  const mod = parts.isHttps ? 'https' : 'http'
  const hasMpFile = hasMultipartBody(req) && req.multipartFields.some((f) => f.fieldType === 'file')
  const lines: string[] = [`import ${mod} from 'node:${mod}'`]
  if (hasBinaryBody(req) || hasMpFile) {
    lines.push("import { readFileSync } from 'node:fs'")
  }
  lines.push('')

  const hdrs = hasMultipartBody(req) ? headersWithoutContentType(req.headers) : [...req.headers]
  if (hasMultipartBody(req)) {
    const boundary = '----SimMockFormBoundary'
    lines.push(`const boundary = ${escapeJsString(boundary)}`)
    lines.push('const chunks = []')
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        const baseName = extractBaseName(f.filePath)
        lines.push(
          `chunks.push(Buffer.from(\`--\${boundary}\\r\\nContent-Disposition: form-data; name="${escapeDoubleQuoted(f.key)}"; filename="${escapeDoubleQuoted(baseName)}"\\r\\nContent-Type: ${escapeDoubleQuoted(mime)}\\r\\n\\r\\n\`))`,
        )
        lines.push(`chunks.push(readFileSync(${escapeJsString(f.filePath)}))`)
        lines.push("chunks.push(Buffer.from('\\r\\n'))")
      } else {
        lines.push(
          `chunks.push(Buffer.from(\`--\${boundary}\\r\\nContent-Disposition: form-data; name="${escapeDoubleQuoted(f.key)}"\\r\\n\\r\\n\` + ${escapeJsString(f.value)} + '\\r\\n'))`,
        )
      }
    }
    lines.push('chunks.push(Buffer.from(`--${boundary}--\\r\\n`))')
    lines.push('const payload = Buffer.concat(chunks)')
  } else if (hasBinaryBody(req)) {
    lines.push(`const payload = readFileSync(${escapeJsString(req.binaryFilePath)})`)
  } else if (hasUrlencodedBody(req)) {
    lines.push(`const payload = Buffer.from(${escapeJsString(encodeUrlencoded(req.urlencodedPairs))})`)
  } else if (hasTextBody(req)) {
    lines.push(`const payload = Buffer.from(${escapeJsString(req.bodyText)})`)
  }

  const hasPayload =
    hasMultipartBody(req) || hasBinaryBody(req) || hasUrlencodedBody(req) || hasTextBody(req)
  lines.push('const options = {')
  lines.push(`${pad}hostname: ${escapeJsString(parts.hostname)},`)
  if (parts.port) lines.push(`${pad}port: ${Number(parts.port) || escapeJsString(parts.port)},`)
  lines.push(`${pad}path: ${escapeJsString(parts.pathWithQuery)},`)
  lines.push(`${pad}method: ${escapeJsString(req.method)},`)
  if (parts.isHttps && req.insecureTls) lines.push(`${pad}rejectUnauthorized: false,`)
  if (req.includeTimeout) lines.push(`${pad}timeout: ${req.timeoutMs},`)
  lines.push(`${pad}headers: {`)
  for (const h of hdrs) {
    lines.push(`${pad}${pad}${escapeJsString(h.key)}: ${escapeJsString(h.value)},`)
  }
  if (hasMultipartBody(req)) {
    lines.push(`${pad}${pad}'Content-Type': \`multipart/form-data; boundary=\${boundary}\`,`)
  }
  if (hasPayload) {
    lines.push(`${pad}${pad}'Content-Length': payload.length,`)
  }
  lines.push(`${pad}},`)
  lines.push('}')
  lines.push('')
  lines.push(`const req = ${mod}.request(options, (res) => {`)
  lines.push(`${pad}const out = []`)
  lines.push(`${pad}res.on('data', (chunk) => out.push(chunk))`)
  lines.push(`${pad}res.on('end', () => console.log(res.statusCode, Buffer.concat(out).toString()))`)
  lines.push('})')
  lines.push("req.on('error', console.error)")
  if (hasPayload) {
    lines.push('req.write(payload)')
  }
  lines.push('req.end()')
  return lines.join('\n')
}

function genNodeRequest(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = ["const request = require('request')"]
  if (hasMultipartBody(req) || hasBinaryBody(req)) {
    lines.push("const fs = require('node:fs')")
  }
  lines.push('')
  lines.push('const options = {')
  lines.push(`${pad}method: ${escapeJsString(req.method)},`)
  lines.push(`${pad}url: ${escapeJsString(req.url)},`)
  lines.push(`${pad}followRedirect: ${req.followRedirects ? 'true' : 'false'},`)
  if (req.includeTimeout) lines.push(`${pad}timeout: ${req.timeoutMs},`)
  if (req.insecureTls) lines.push(`${pad}strictSSL: false,`)
  if (req.headers.length > 0) {
    lines.push(`${pad}headers: {`)
    for (const h of req.headers) {
      lines.push(`${pad}${pad}${escapeJsString(h.key)}: ${escapeJsString(h.value)},`)
    }
    lines.push(`${pad}},`)
  }
  if (hasMultipartBody(req)) {
    lines.push(`${pad}formData: {`)
    for (const f of req.multipartFields) {
      const val =
        f.fieldType === 'file'
          ? `fs.createReadStream(${escapeJsString(f.filePath)})`
          : escapeJsString(f.value)
      lines.push(`${pad}${pad}${escapeJsString(f.key)}: ${val},`)
    }
    lines.push(`${pad}},`)
  } else if (hasUrlencodedBody(req)) {
    lines.push(`${pad}form: {`)
    for (const p of req.urlencodedPairs) {
      lines.push(`${pad}${pad}${escapeJsString(p.key)}: ${escapeJsString(p.value)},`)
    }
    lines.push(`${pad}},`)
  } else if (hasBinaryBody(req)) {
    lines.push(`${pad}body: fs.readFileSync(${escapeJsString(req.binaryFilePath)}),`)
  } else if (hasTextBody(req)) {
    lines.push(`${pad}body: ${escapeJsString(req.bodyText)},`)
  }
  lines.push('}')
  lines.push('request(options, (error, response, body) => {')
  lines.push(`${pad}if (error) throw new Error(error)`)
  lines.push(`${pad}console.log(response.statusCode, body)`)
  lines.push('})')
  return lines.join('\n')
}

function genNodeUnirest(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    "const unirest = require('unirest')",
    `const req = unirest(${escapeJsString(req.method)}, ${escapeJsString(req.url)})`,
  ]
  if (req.headers.length > 0) {
    lines.push(`${pad}.headers({`)
    for (const h of req.headers) {
      lines.push(`${pad}${pad}${escapeJsString(h.key)}: ${escapeJsString(h.value)},`)
    }
    lines.push(`${pad}})`)
  }
  if (req.includeTimeout) lines.push(`${pad}.timeout(${req.timeoutMs})`)
  if (hasMultipartBody(req)) {
    for (const f of req.multipartFields) {
      lines.push(
        f.fieldType === 'file'
          ? `${pad}.attach(${escapeJsString(f.key)}, ${escapeJsString(f.filePath)})`
          : `${pad}.field(${escapeJsString(f.key)}, ${escapeJsString(f.value)})`,
      )
    }
  } else if (hasUrlencodedBody(req)) {
    for (const p of req.urlencodedPairs) {
      lines.push(`${pad}.field(${escapeJsString(p.key)}, ${escapeJsString(p.value)})`)
    }
  } else if (hasTextBody(req)) {
    lines.push(`${pad}.send(${escapeJsString(req.bodyText)})`)
  }
  lines.push(`${pad}.end((res) => {`)
  lines.push(`${pad}${pad}if (res.error) throw new Error(res.error)`)
  lines.push(`${pad}${pad}console.log(res.statusCode, res.raw_body)`)
  lines.push(`${pad}})`)
  return lines.join('\n')
}

function genGoNative(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const isMp = hasMultipartBody(req)
  const isBin = hasBinaryBody(req)
  const isUrlenc = hasUrlencodedBody(req)
  const isText = hasTextBody(req)
  const hasMpFile = isMp && req.multipartFields.some((f) => f.fieldType === 'file')

  const imports: string[] = ['"fmt"', '"io"', '"net/http"']
  if (isMp) {
    imports.push('"bytes"', '"mime/multipart"')
  }
  if (isText || isUrlenc) imports.push('"strings"')
  if (isBin || hasMpFile) imports.push('"os"')
  if (hasMpFile) imports.push('"path/filepath"')
  if (req.includeTimeout) imports.push('"time"')
  if (req.insecureTls) imports.push('"crypto/tls"')
  imports.sort()

  const lines: string[] = ['package main', '', 'import (', ...imports.map((i) => `${pad}${i}`), ')', '', 'func main() {']
  let bodyExpr = 'nil'
  if (isMp) {
    lines.push(`${pad}payload := &bytes.Buffer{}`)
    lines.push(`${pad}writer := multipart.NewWriter(payload)`)
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        lines.push(`${pad}part, err := writer.CreateFormFile(${escapeGoString(f.key)}, filepath.Base(${escapeGoString(f.filePath)}))`)
        lines.push(`${pad}if err != nil { panic(err) }`)
        lines.push(`${pad}fp, err := os.Open(${escapeGoString(f.filePath)})`)
        lines.push(`${pad}if err != nil { panic(err) }`)
        lines.push(`${pad}if _, err = io.Copy(part, fp); err != nil { fp.Close(); panic(err) }`)
        lines.push(`${pad}fp.Close()`)
      } else {
        lines.push(`${pad}if err := writer.WriteField(${escapeGoString(f.key)}, ${escapeGoString(f.value)}); err != nil { panic(err) }`)
      }
    }
    lines.push(`${pad}if err := writer.Close(); err != nil { panic(err) }`)
    bodyExpr = 'payload'
  } else if (isUrlenc) {
    lines.push(`${pad}payload := strings.NewReader(${escapeGoString(encodeUrlencoded(req.urlencodedPairs))})`)
    bodyExpr = 'payload'
  } else if (isBin) {
    lines.push(`${pad}payload, err := os.Open(${escapeGoString(req.binaryFilePath)})`)
    lines.push(`${pad}if err != nil { panic(err) }`)
    lines.push(`${pad}defer payload.Close()`)
    bodyExpr = 'payload'
  } else if (isText) {
    lines.push(`${pad}payload := strings.NewReader(${escapeGoString(req.bodyText)})`)
    bodyExpr = 'payload'
  }

  lines.push(`${pad}req, err := http.NewRequest(${escapeGoString(req.method)}, ${escapeGoString(req.url)}, ${bodyExpr})`)
  lines.push(`${pad}if err != nil { panic(err) }`)
  const hdrs = isMp ? headersWithoutContentType(req.headers) : req.headers
  for (const h of hdrs) {
    lines.push(`${pad}req.Header.Set(${escapeGoString(h.key)}, ${escapeGoString(h.value)})`)
  }
  if (isMp) {
    lines.push(`${pad}req.Header.Set("Content-Type", writer.FormDataContentType())`)
  }
  lines.push(`${pad}client := &http.Client{`)
  if (req.includeTimeout) lines.push(`${pad}${pad}Timeout: ${req.timeoutSeconds} * time.Second,`)
  if (!req.followRedirects) {
    lines.push(`${pad}${pad}CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },`)
  }
  if (req.insecureTls) {
    lines.push(`${pad}${pad}Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}},`)
  }
  lines.push(`${pad}}`)
  lines.push(`${pad}resp, err := client.Do(req)`)
  lines.push(`${pad}if err != nil { panic(err) }`)
  lines.push(`${pad}defer resp.Body.Close()`)
  lines.push(`${pad}body, _ := io.ReadAll(resp.Body)`)
  lines.push(`${pad}fmt.Println(resp.StatusCode, string(body))`)
  lines.push('}')
  return lines.join('\n')
}

function genRustReqwest(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    'use reqwest::{Client, Method};',
    ...(req.includeTimeout ? ['use std::time::Duration;'] : []),
    '',
    '#[tokio::main]',
    'async fn main() -> Result<(), Box<dyn std::error::Error>> {',
    `${pad}let client = Client::builder()`,
  ]
  if (req.includeTimeout) lines.push(`${pad}${pad}.timeout(Duration::from_secs(${req.timeoutSeconds}))`)
  if (req.insecureTls) lines.push(`${pad}${pad}.danger_accept_invalid_certs(true)`)
  if (!req.followRedirects) lines.push(`${pad}${pad}.redirect(reqwest::redirect::Policy::none())`)
  lines.push(`${pad}${pad}.build()?;`)
  lines.push('')
  if (hasMultipartBody(req)) {
    lines.push(`${pad}let mut form = reqwest::multipart::Form::new();`)
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        const baseName = extractBaseName(f.filePath)
        lines.push(
          `${pad}let part = reqwest::multipart::Part::bytes(std::fs::read(${escapeRustString(f.filePath)})?).file_name(${escapeRustString(baseName)}).mime_str(${escapeRustString(mime)})?;`,
        )
        lines.push(`${pad}form = form.part(${escapeRustString(f.key)}, part);`)
      } else {
        lines.push(`${pad}form = form.text(${escapeRustString(f.key)}, ${escapeRustString(f.value)});`)
      }
    }
    lines.push('')
  }
  const hdrs = hasMultipartBody(req) ? headersWithoutContentType(req.headers) : req.headers
  lines.push(`${pad}let response = client`)
  lines.push(`${pad}${pad}.request(Method::from_bytes(b${escapeRustString(req.method)})?, ${escapeRustString(req.url)})`)
  for (const h of hdrs) {
    lines.push(`${pad}${pad}.header(${escapeRustString(h.key)}, ${escapeRustString(h.value)})`)
  }
  if (hasMultipartBody(req)) {
    lines.push(`${pad}${pad}.multipart(form)`)
  } else if (hasUrlencodedBody(req)) {
    const items = req.urlencodedPairs
      .map((p) => `(${escapeRustString(p.key)}, ${escapeRustString(p.value)})`)
      .join(', ')
    lines.push(`${pad}${pad}.form(&[${items}])`)
  } else if (hasBinaryBody(req)) {
    lines.push(`${pad}${pad}.body(std::fs::read(${escapeRustString(req.binaryFilePath)})?)`)
  } else if (hasTextBody(req)) {
    lines.push(`${pad}${pad}.body(${escapeRustString(req.bodyText)})`)
  }
  lines.push(`${pad}${pad}.send()`)
  lines.push(`${pad}${pad}.await?;`)
  lines.push(`${pad}println!("{} {}", response.status(), response.text().await?);`)
  lines.push(`${pad}Ok(())`)
  lines.push('}')
  return lines.join('\n')
}

function genPhpCurl(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    '<?php',
    '$curl = curl_init();',
    'curl_setopt_array($curl, [',
    `${pad}CURLOPT_URL => ${escapePhpSingle(req.url)},`,
    `${pad}CURLOPT_RETURNTRANSFER => true,`,
    req.method === 'HEAD'
      ? `${pad}CURLOPT_NOBODY => true,`
      : `${pad}CURLOPT_CUSTOMREQUEST => ${escapePhpSingle(req.method)},`,
    `${pad}CURLOPT_FOLLOWLOCATION => ${req.followRedirects ? 'true' : 'false'},`,
  ]
  if (req.includeTimeout) lines.push(`${pad}CURLOPT_TIMEOUT => ${req.timeoutSeconds},`)
  if (req.insecureTls) {
    lines.push(`${pad}CURLOPT_SSL_VERIFYPEER => false,`)
    lines.push(`${pad}CURLOPT_SSL_VERIFYHOST => 0,`)
  }
  if (req.headers.length > 0) {
    lines.push(`${pad}CURLOPT_HTTPHEADER => [`)
    for (const h of req.headers) {
      lines.push(`${pad}${pad}${escapePhpSingle(`${h.key}: ${h.value}`)},`)
    }
    lines.push(`${pad}],`)
  }
  if (hasMultipartBody(req)) {
    lines.push(`${pad}CURLOPT_POSTFIELDS => [`)
    for (const f of req.multipartFields) {
      const val =
        f.fieldType === 'file'
          ? `new CURLFile(${escapePhpSingle(f.filePath)}${f.contentType ? `, ${escapePhpSingle(f.contentType)}` : ''})`
          : escapePhpSingle(f.value)
      lines.push(`${pad}${pad}${escapePhpSingle(f.key)} => ${val},`)
    }
    lines.push(`${pad}],`)
  } else if (hasUrlencodedBody(req)) {
    lines.push(`${pad}CURLOPT_POSTFIELDS => ${escapePhpSingle(encodeUrlencoded(req.urlencodedPairs))},`)
  } else if (hasBinaryBody(req)) {
    lines.push(`${pad}CURLOPT_POSTFIELDS => file_get_contents(${escapePhpSingle(req.binaryFilePath)}),`)
  } else if (hasTextBody(req)) {
    lines.push(`${pad}CURLOPT_POSTFIELDS => ${escapePhpSingle(req.bodyText)},`)
  }
  lines.push(']);')
  lines.push('$response = curl_exec($curl);')
  lines.push('$status = curl_getinfo($curl, CURLINFO_HTTP_CODE);')
  lines.push('curl_close($curl);')
  lines.push('echo $status . "\\n" . $response;')
  return lines.join('\n')
}

function genPhpGuzzle(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    '<?php',
    "require 'vendor/autoload.php';",
    '',
    '$client = new \\GuzzleHttp\\Client([',
    `${pad}'allow_redirects' => ${req.followRedirects ? 'true' : 'false'},`,
    ...(req.insecureTls ? [`${pad}'verify' => false,`] : []),
    ...(req.includeTimeout ? [`${pad}'timeout' => ${req.timeoutSeconds},`] : []),
    ']);',
    '',
    `$response = $client->request(${escapePhpSingle(req.method)}, ${escapePhpSingle(req.url)}, [`,
  ]
  if (req.headers.length > 0) {
    lines.push(`${pad}'headers' => [`)
    for (const h of req.headers) {
      lines.push(`${pad}${pad}${escapePhpSingle(h.key)} => ${escapePhpSingle(h.value)},`)
    }
    lines.push(`${pad}],`)
  }
  if (hasMultipartBody(req)) {
    lines.push(`${pad}'multipart' => [`)
    for (const f of req.multipartFields) {
      const contents =
        f.fieldType === 'file' ? `fopen(${escapePhpSingle(f.filePath)}, 'r')` : escapePhpSingle(f.value)
      lines.push(`${pad}${pad}['name' => ${escapePhpSingle(f.key)}, 'contents' => ${contents}],`)
    }
    lines.push(`${pad}],`)
  } else if (hasUrlencodedBody(req)) {
    lines.push(`${pad}'form_params' => [`)
    for (const p of req.urlencodedPairs) {
      lines.push(`${pad}${pad}${escapePhpSingle(p.key)} => ${escapePhpSingle(p.value)},`)
    }
    lines.push(`${pad}],`)
  } else if (hasBinaryBody(req)) {
    lines.push(`${pad}'body' => fopen(${escapePhpSingle(req.binaryFilePath)}, 'r'),`)
  } else if (hasTextBody(req)) {
    lines.push(`${pad}'body' => ${escapePhpSingle(req.bodyText)},`)
  }
  lines.push(']);')
  lines.push('echo $response->getStatusCode() . "\\n" . $response->getBody();')
  return lines.join('\n')
}

function genPhpHttpRequest2(req: NormalizedSnippetRequest): string {
  const lines: string[] = [
    '<?php',
    "require_once 'HTTP/Request2.php';",
    '$request = new HTTP_Request2();',
    `$request->setUrl(${escapePhpSingle(req.url)});`,
    `$request->setMethod(${escapePhpSingle(req.method)});`,
    `$request->setConfig(['follow_redirects' => ${req.followRedirects ? 'true' : 'false'}${req.includeTimeout ? `, 'timeout' => ${req.timeoutSeconds}` : ''}]);`,
  ]
  if (req.headers.length > 0) {
    lines.push('$request->setHeader([');
    for (const h of req.headers) {
      lines.push(`  ${escapePhpSingle(h.key)} => ${escapePhpSingle(h.value)},`)
    }
    lines.push(']);')
  }
  if (hasMultipartBody(req)) {
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        lines.push(`$request->addUpload(${escapePhpSingle(f.key)}, ${escapePhpSingle(f.filePath)});`)
      } else {
        lines.push(`$request->addPostParameter(${escapePhpSingle(f.key)}, ${escapePhpSingle(f.value)});`)
      }
    }
  } else if (hasUrlencodedBody(req)) {
    for (const p of req.urlencodedPairs) {
      lines.push(`$request->addPostParameter(${escapePhpSingle(p.key)}, ${escapePhpSingle(p.value)});`)
    }
  } else if (hasBinaryBody(req)) {
    lines.push(`$request->setBody(file_get_contents(${escapePhpSingle(req.binaryFilePath)}));`)
  } else if (hasTextBody(req)) {
    lines.push(`$request->setBody(${escapePhpSingle(req.bodyText)});`)
  }
  lines.push('$response = $request->send();')
  lines.push('echo $response->getStatus() . "\\n" . $response->getBody();')
  return lines.join('\n')
}

function genPhpPeclHttp(req: NormalizedSnippetRequest): string {
  const lines: string[] = [
    '<?php',
    '$client = new http\\Client;',
    '$request = new http\\Client\\Request;',
    `$request->setRequestUrl(${escapePhpSingle(req.url)});`,
    `$request->setRequestMethod(${escapePhpSingle(req.method)});`,
  ]
  if (req.headers.length > 0) {
    lines.push('$request->setHeaders([');
    for (const h of req.headers) {
      lines.push(`  ${escapePhpSingle(h.key)} => ${escapePhpSingle(h.value)},`)
    }
    lines.push(']);')
  }
  if (hasMultipartBody(req) || hasUrlencodedBody(req) || hasBinaryBody(req) || hasTextBody(req)) {
    lines.push('$body = new http\\Message\\Body;')
    if (hasMultipartBody(req)) {
      lines.push('$body->addForm([');
      for (const f of req.multipartFields.filter((x) => x.fieldType === 'text')) {
        lines.push(`  ${escapePhpSingle(f.key)} => ${escapePhpSingle(f.value)},`)
      }
      lines.push('], [')
      for (const f of req.multipartFields.filter((x) => x.fieldType === 'file')) {
        lines.push(
          `  ['name' => ${escapePhpSingle(f.key)}, 'file' => ${escapePhpSingle(f.filePath)}, 'type' => ${escapePhpSingle(f.contentType || 'application/octet-stream')}],`,
        )
      }
      lines.push(']);')
    } else if (hasUrlencodedBody(req)) {
      lines.push(`$body->append(${escapePhpSingle(encodeUrlencoded(req.urlencodedPairs))});`)
    } else if (hasBinaryBody(req)) {
      lines.push(`$body->append(file_get_contents(${escapePhpSingle(req.binaryFilePath)}));`)
    } else {
      lines.push(`$body->append(${escapePhpSingle(req.bodyText)});`)
    }
    lines.push('$request->setBody($body);')
  }
  lines.push('$client->enqueue($request)->send();')
  lines.push('$response = $client->getResponse();')
  lines.push('echo $response->getResponseCode() . "\\n" . $response->getBody();')
  return lines.join('\n')
}

function genCSharpHttpClient(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const hasFile =
    hasBinaryBody(req) ||
    (hasMultipartBody(req) && req.multipartFields.some((f) => f.fieldType === 'file'))
  const lines: string[] = [
    ...(hasFile ? ['using System.IO;'] : []),
    'using System.Net.Http;',
    'using System.Text;',
    '',
    'using var handler = new HttpClientHandler',
    '{',
    `${pad}AllowAutoRedirect = ${req.followRedirects ? 'true' : 'false'},`,
    ...(req.insecureTls
      ? [`${pad}ServerCertificateCustomValidationCallback = HttpClientHandler.DangerousAcceptAnyServerCertificateValidator,`]
      : []),
    '};',
    'using var client = new HttpClient(handler);',
    ...(req.includeTimeout ? [`client.Timeout = TimeSpan.FromSeconds(${req.timeoutSeconds});`] : []),
    `using var request = new HttpRequestMessage(new HttpMethod(${escapeCSharpRegular(req.method)}), ${escapeCSharpRegular(req.url)});`,
  ]
  for (const h of req.headers) {
    if (h.key.toLowerCase() === 'content-type') continue
    lines.push(`request.Headers.TryAddWithoutValidation(${escapeCSharpRegular(h.key)}, ${escapeCSharpRegular(h.value)});`)
  }
  if (hasMultipartBody(req)) {
    lines.push('var content = new MultipartFormDataContent();')
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        lines.push(
          `content.Add(new StreamContent(File.OpenRead(${escapeCSharpRegular(f.filePath)})), ${escapeCSharpRegular(f.key)}, ${escapeCSharpRegular(extractBaseName(f.filePath))});`,
        )
      } else {
        lines.push(`content.Add(new StringContent(${escapeCSharpRegular(f.value)}), ${escapeCSharpRegular(f.key)});`)
      }
    }
    lines.push('request.Content = content;')
  } else if (hasUrlencodedBody(req)) {
    lines.push('request.Content = new FormUrlEncodedContent(new[] {')
    for (const p of req.urlencodedPairs) {
      lines.push(
        `${pad}new KeyValuePair<string, string>(${escapeCSharpRegular(p.key)}, ${escapeCSharpRegular(p.value)}),`,
      )
    }
    lines.push('});')
  } else if (hasBinaryBody(req)) {
    lines.push(`request.Content = new ByteArrayContent(File.ReadAllBytes(${escapeCSharpRegular(req.binaryFilePath)}));`)
  } else if (hasTextBody(req)) {
    const mime = (req.contentType || 'text/plain').split(';')[0].trim()
    lines.push(
      `request.Content = new StringContent(${escapeCSharpRegular(req.bodyText)}, Encoding.UTF8, ${escapeCSharpRegular(mime)});`,
    )
  }
  lines.push('using var response = await client.SendAsync(request);')
  lines.push('Console.WriteLine($"{(int)response.StatusCode} {await response.Content.ReadAsStringAsync()}");')
  return lines.join('\n')
}

function genCSharpRestSharp(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    'using RestSharp;',
    '',
    `var options = new RestClientOptions(${escapeCSharpRegular(req.url)})`,
    '{',
    `${pad}FollowRedirects = ${req.followRedirects ? 'true' : 'false'},`,
    ...(req.includeTimeout ? [`${pad}Timeout = TimeSpan.FromSeconds(${req.timeoutSeconds}),`] : []),
    '};',
    'var client = new RestClient(options);',
    `var request = new RestRequest("", Method.${toPascalMethod(req.method)});`,
  ]
  for (const h of req.headers) {
    lines.push(`request.AddHeader(${escapeCSharpRegular(h.key)}, ${escapeCSharpRegular(h.value)});`)
  }
  if (hasMultipartBody(req)) {
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        lines.push(`request.AddFile(${escapeCSharpRegular(f.key)}, ${escapeCSharpRegular(f.filePath)});`)
      } else {
        lines.push(`request.AddParameter(${escapeCSharpRegular(f.key)}, ${escapeCSharpRegular(f.value)});`)
      }
    }
  } else if (hasUrlencodedBody(req)) {
    for (const p of req.urlencodedPairs) {
      lines.push(`request.AddParameter(${escapeCSharpRegular(p.key)}, ${escapeCSharpRegular(p.value)});`)
    }
  } else if (hasBinaryBody(req)) {
    lines.push(`request.AddFile("file", ${escapeCSharpRegular(req.binaryFilePath)});`)
  } else if (hasTextBody(req)) {
    const mime = (req.contentType || 'text/plain').split(';')[0].trim()
    lines.push(`request.AddStringBody(${escapeCSharpRegular(req.bodyText)}, ${escapeCSharpRegular(mime)});`)
  }
  lines.push('var response = await client.ExecuteAsync(request);')
  lines.push('Console.WriteLine($"{(int)response.StatusCode} {response.Content}");')
  return lines.join('\n')
}

function toPascalMethod(method: string): string {
  const m = method.toUpperCase()
  const known: Record<string, string> = {
    GET: 'Get',
    POST: 'Post',
    PUT: 'Put',
    PATCH: 'Patch',
    DELETE: 'Delete',
    HEAD: 'Head',
    OPTIONS: 'Options',
  }
  return known[m] ?? 'Get'
}

function genKotlinOkHttp(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    ...(hasMultipartBody(req) ? ['import okhttp3.MultipartBody'] : []),
    ...(hasUrlencodedBody(req) ? ['import okhttp3.FormBody'] : []),
    ...(hasBinaryBody(req) || (hasMultipartBody(req) && req.multipartFields.some((f) => f.fieldType === 'file'))
      ? ['import java.io.File', 'import okhttp3.RequestBody.Companion.asRequestBody']
      : []),
    'import okhttp3.MediaType.Companion.toMediaType',
    'import okhttp3.OkHttpClient',
    'import okhttp3.Request',
    'import okhttp3.RequestBody.Companion.toRequestBody',
    ...(req.includeTimeout ? ['import java.util.concurrent.TimeUnit'] : []),
    '',
    'val client = OkHttpClient.Builder()',
    ...(req.includeTimeout ? [`${pad}.callTimeout(${req.timeoutSeconds}, TimeUnit.SECONDS)`] : []),
    ...(!req.followRedirects ? [`${pad}.followRedirects(false)`] : []),
    `${pad}.build()`,
  ]
  let bodyExpr = methodRequiresBody(req.method) ? 'ByteArray(0).toRequestBody(null)' : 'null'
  if (hasMultipartBody(req)) {
    lines.push('val body = MultipartBody.Builder().setType(MultipartBody.FORM)')
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        lines.push(
          `${pad}.addFormDataPart(${escapeKotlinDouble(f.key)}, ${escapeKotlinDouble(extractBaseName(f.filePath))}, File(${escapeKotlinDouble(f.filePath)}).asRequestBody(${escapeKotlinDouble(mime)}.toMediaType()))`,
        )
      } else {
        lines.push(`${pad}.addFormDataPart(${escapeKotlinDouble(f.key)}, ${escapeKotlinDouble(f.value)})`)
      }
    }
    lines.push(`${pad}.build()`)
    bodyExpr = 'body'
  } else if (hasUrlencodedBody(req)) {
    lines.push('val body = FormBody.Builder()')
    for (const p of req.urlencodedPairs) {
      lines.push(`${pad}.add(${escapeKotlinDouble(p.key)}, ${escapeKotlinDouble(p.value)})`)
    }
    lines.push(`${pad}.build()`)
    bodyExpr = 'body'
  } else if (hasBinaryBody(req)) {
    const mime = req.contentType || 'application/octet-stream'
    lines.push(`val body = File(${escapeKotlinDouble(req.binaryFilePath)}).asRequestBody(${escapeKotlinDouble(mime)}.toMediaType())`)
    bodyExpr = 'body'
  } else if (hasTextBody(req)) {
    const mime = req.contentType || 'text/plain'
    lines.push(`val body = ${escapeKotlinDouble(req.bodyText)}.toRequestBody(${escapeKotlinDouble(mime)}.toMediaType())`)
    bodyExpr = 'body'
  }
  lines.push('val request = Request.Builder()')
  lines.push(`${pad}.url(${escapeKotlinDouble(req.url)})`)
  lines.push(`${pad}.method(${escapeKotlinDouble(req.method)}, ${bodyExpr})`)
  for (const h of req.headers) {
    lines.push(`${pad}.addHeader(${escapeKotlinDouble(h.key)}, ${escapeKotlinDouble(h.value)})`)
  }
  lines.push(`${pad}.build()`)
  lines.push('client.newCall(request).execute().use { response ->')
  lines.push(`${pad}println("${'${'}response.code} ${'${'}response.body?.string().orEmpty()}")`)
  lines.push('}')
  return lines.join('\n')
}

function genSwiftUrlSession(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const hdrs = hasMultipartBody(req) ? headersWithoutContentType(req.headers) : req.headers
  const lines: string[] = [
    'import Foundation',
    '',
    `guard let url = URL(string: ${escapeSwiftDouble(req.url)}) else { fatalError("Invalid URL") }`,
    'var request = URLRequest(url: url)',
    `request.httpMethod = ${escapeSwiftDouble(req.method)}`,
    ...(req.includeTimeout ? [`request.timeoutInterval = ${req.timeoutSeconds}`] : []),
  ]
  for (const h of hdrs) {
    lines.push(
      `request.setValue(${escapeSwiftDouble(h.value)}, forHTTPHeaderField: ${escapeSwiftDouble(h.key)})`,
    )
  }
  if (hasMultipartBody(req)) {
    const boundary = '----SimMockFormBoundary'
    lines.push(`let boundary = ${escapeSwiftDouble(boundary)}`)
    lines.push(`request.setValue("multipart/form-data; boundary=\\(boundary)", forHTTPHeaderField: "Content-Type")`)
    lines.push('var body = Data()')
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        const baseName = extractBaseName(f.filePath)
        lines.push(
          `body.append(Data("--\\(boundary)\\r\\nContent-Disposition: form-data; name=\\"${escapeDoubleQuoted(f.key)}\\"; filename=\\"${escapeDoubleQuoted(baseName)}\\"\\r\\nContent-Type: ${escapeDoubleQuoted(mime)}\\r\\n\\r\\n".utf8))`,
        )
        lines.push(`body.append(try Data(contentsOf: URL(fileURLWithPath: ${escapeSwiftDouble(f.filePath)})))`)
        lines.push('body.append(Data("\\r\\n".utf8))')
      } else {
        lines.push(
          `body.append(Data("--\\(boundary)\\r\\nContent-Disposition: form-data; name=\\"${escapeDoubleQuoted(f.key)}\\"\\r\\n\\r\\n".utf8))`,
        )
        lines.push(`body.append(Data(${escapeSwiftDouble(f.value)}.utf8))`)
        lines.push('body.append(Data("\\r\\n".utf8))')
      }
    }
    lines.push('body.append(Data("--\\(boundary)--\\r\\n".utf8))')
    lines.push('request.httpBody = body')
  } else if (hasUrlencodedBody(req)) {
    lines.push(`request.httpBody = ${escapeSwiftDouble(encodeUrlencoded(req.urlencodedPairs))}.data(using: .utf8)`)
  } else if (hasBinaryBody(req)) {
    lines.push(`request.httpBody = try Data(contentsOf: URL(fileURLWithPath: ${escapeSwiftDouble(req.binaryFilePath)}))`)
  } else if (hasTextBody(req)) {
    lines.push(`request.httpBody = ${escapeSwiftDouble(req.bodyText)}.data(using: .utf8)`)
  }
  lines.push('')
  lines.push('let semaphore = DispatchSemaphore(value: 0)')
  lines.push('let task = URLSession.shared.dataTask(with: request) { data, response, error in')
  lines.push(`${pad}defer { semaphore.signal() }`)
  lines.push(`${pad}if let error = error { fputs("\\(error)\\n", stderr); return }`)
  lines.push(`${pad}let status = (response as? HTTPURLResponse)?.statusCode ?? 0`)
  lines.push(`${pad}let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""`)
  lines.push(`${pad}print("\\(status) \\(text)")`)
  lines.push('}')
  lines.push('task.resume()')
  lines.push('semaphore.wait()')
  return lines.join('\n')
}

function genObjcNsUrlSession(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const hdrs = hasMultipartBody(req) ? headersWithoutContentType(req.headers) : req.headers
  const lines: string[] = [
    '#import <Foundation/Foundation.h>',
    '',
    `NSURL *url = [NSURL URLWithString:@${escapeObjcDouble(req.url)}];`,
    'NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];',
    `request.HTTPMethod = @${escapeObjcDouble(req.method)};`,
    ...(req.includeTimeout ? [`request.timeoutInterval = ${req.timeoutSeconds};`] : []),
  ]
  for (const h of hdrs) {
    lines.push(
      `[request setValue:@${escapeObjcDouble(h.value)} forHTTPHeaderField:@${escapeObjcDouble(h.key)}];`,
    )
  }
  if (hasMultipartBody(req)) {
    const boundary = '----SimMockFormBoundary'
    lines.push(`NSString *boundary = @${escapeObjcDouble(boundary)};`)
    lines.push('[request setValue:[NSString stringWithFormat:@"multipart/form-data; boundary=%@", boundary] forHTTPHeaderField:@"Content-Type"];')
    lines.push('NSMutableData *body = [NSMutableData data];')
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        const baseName = extractBaseName(f.filePath)
        lines.push(
          `[body appendData:[[NSString stringWithFormat:@"--%@\\r\\nContent-Disposition: form-data; name=\\"${escapeDoubleQuoted(f.key)}\\"; filename=\\"${escapeDoubleQuoted(baseName)}\\"\\r\\nContent-Type: ${escapeDoubleQuoted(mime)}\\r\\n\\r\\n", boundary] dataUsingEncoding:NSUTF8StringEncoding]];`,
        )
        lines.push(`[body appendData:[NSData dataWithContentsOfFile:@${escapeObjcDouble(f.filePath)}]];`)
        lines.push('[body appendData:[@"\\r\\n" dataUsingEncoding:NSUTF8StringEncoding]];')
      } else {
        lines.push(
          `[body appendData:[[NSString stringWithFormat:@"--%@\\r\\nContent-Disposition: form-data; name=\\"${escapeDoubleQuoted(f.key)}\\"\\r\\n\\r\\n%@\\r\\n", boundary, @${escapeObjcDouble(f.value)}] dataUsingEncoding:NSUTF8StringEncoding]];`,
        )
      }
    }
    lines.push('[body appendData:[[NSString stringWithFormat:@"--%@--\\r\\n", boundary] dataUsingEncoding:NSUTF8StringEncoding]];')
    lines.push('request.HTTPBody = body;')
  } else if (hasUrlencodedBody(req)) {
    lines.push(
      `request.HTTPBody = [@${escapeObjcDouble(encodeUrlencoded(req.urlencodedPairs))} dataUsingEncoding:NSUTF8StringEncoding];`,
    )
  } else if (hasBinaryBody(req)) {
    lines.push(`request.HTTPBody = [NSData dataWithContentsOfFile:@${escapeObjcDouble(req.binaryFilePath)}];`)
  } else if (hasTextBody(req)) {
    lines.push(`request.HTTPBody = [@${escapeObjcDouble(req.bodyText)} dataUsingEncoding:NSUTF8StringEncoding];`)
  }
  lines.push('')
  lines.push('dispatch_semaphore_t sema = dispatch_semaphore_create(0);')
  lines.push(
    'NSURLSessionDataTask *task = [[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {',
  )
  lines.push(`${pad}if (error) { NSLog(@"%@", error); } else {`)
  lines.push(`${pad}${pad}NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];`)
  lines.push(`${pad}${pad}NSLog(@"%@", text);`)
  lines.push(`${pad}}`)
  lines.push(`${pad}dispatch_semaphore_signal(sema);`)
  lines.push('}];')
  lines.push('[task resume];')
  lines.push('dispatch_semaphore_wait(sema, DISPATCH_TIME_FOREVER);')
  return lines.join('\n')
}

function genRubyNetHttp(req: NormalizedSnippetRequest): string {
  const parts = parseUrlParts(req.url)
  const methodClass = `Net::HTTP::${toPascalMethod(req.method)}`
  const isMp = hasMultipartBody(req)
  const hasMpFile = isMp && req.multipartFields.some((f) => f.fieldType === 'file')
  const hdrs = isMp ? headersWithoutContentType(req.headers) : req.headers
  const lines: string[] = [
    'require "uri"',
    'require "net/http"',
    ...(parts.isHttps && req.insecureTls ? ['require "openssl"'] : []),
    '',
    `uri = URI(${escapeRubyDouble(req.url)})`,
    'http = Net::HTTP.new(uri.host, uri.port)',
  ]
  if (parts.isHttps) {
    lines.push('http.use_ssl = true')
    if (req.insecureTls) lines.push('http.verify_mode = OpenSSL::SSL::VERIFY_NONE')
  }
  if (req.includeTimeout) lines.push(`http.read_timeout = ${req.timeoutSeconds}`)
  lines.push(`request = ${methodClass}.new(uri)`)
  for (const h of hdrs) {
    lines.push(`request[${escapeRubyDouble(h.key)}] = ${escapeRubyDouble(h.value)}`)
  }
  if (isMp) {
    lines.push('opened_files = []')
    lines.push('begin')
    lines.push('  form_data = [')
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        const mime = f.contentType || 'application/octet-stream'
        const baseName = extractBaseName(f.filePath)
        lines.push(`    f_obj = File.open(${escapeRubyDouble(f.filePath)}, "rb")`)
        lines.push('    opened_files << f_obj')
        lines.push(
          `    [${escapeRubyDouble(f.key)}, f_obj, { filename: ${escapeRubyDouble(baseName)}, content_type: ${escapeRubyDouble(mime)} }],`,
        )
      } else {
        lines.push(`    [${escapeRubyDouble(f.key)}, ${escapeRubyDouble(f.value)}],`)
      }
    }
    lines.push('  ]')
    // Ruby 2.6 Net::HTTP#set_form cannot accept variable assignment inside array literal; keep clean form above.
    lines.splice(
      lines.findIndex((l) => l === '  form_data = ['),
      lines.length - lines.findIndex((l) => l === '  form_data = ['),
      '  form_data = []',
      ...req.multipartFields.flatMap((f) => {
        if (f.fieldType === 'file') {
          const mime = f.contentType || 'application/octet-stream'
          const baseName = extractBaseName(f.filePath)
          return [
            `  fp = File.open(${escapeRubyDouble(f.filePath)}, "rb")`,
            '  opened_files << fp',
            `  form_data << [${escapeRubyDouble(f.key)}, fp, { filename: ${escapeRubyDouble(baseName)}, content_type: ${escapeRubyDouble(mime)} }]`,
          ]
        }
        return [`  form_data << [${escapeRubyDouble(f.key)}, ${escapeRubyDouble(f.value)}]`]
      }),
    )
    lines.push('  request.set_form(form_data, "multipart/form-data")')
    lines.push('  response = http.request(request)')
    lines.push('  puts "#{response.code} #{response.body}"')
    lines.push('ensure')
    if (hasMpFile) lines.push('  opened_files.each(&:close)')
    lines.push('end')
    return lines.join('\n')
  }
  if (hasUrlencodedBody(req)) {
    lines.push(
      `request.set_form_data({ ${req.urlencodedPairs.map((p) => `${escapeRubyDouble(p.key)} => ${escapeRubyDouble(p.value)}`).join(', ')} })`,
    )
  } else if (hasBinaryBody(req)) {
    lines.push(`request.body = File.binread(${escapeRubyDouble(req.binaryFilePath)})`)
  } else if (hasTextBody(req)) {
    lines.push(`request.body = ${escapeRubyDouble(req.bodyText)}`)
  }
  lines.push('response = http.request(request)')
  lines.push('puts "#{response.code} #{response.body}"')
  return lines.join('\n')
}

function genDartHttp(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const needsIo = hasBinaryBody(req)
  const lines: string[] = [
    ...(needsIo ? ["import 'dart:io';"] : []),
    "import 'package:http/http.dart' as http;",
    '',
    'Future<void> main() async {',
  ]
  if (hasMultipartBody(req)) {
    lines.push(
      `${pad}final request = http.MultipartRequest(${escapeDartSingle(req.method)}, Uri.parse(${escapeDartSingle(req.url)}));`,
    )
    for (const h of headersWithoutContentType(req.headers)) {
      lines.push(`${pad}request.headers[${escapeDartSingle(h.key)}] = ${escapeDartSingle(h.value)};`)
    }
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        lines.push(
          `${pad}request.files.add(await http.MultipartFile.fromPath(${escapeDartSingle(f.key)}, ${escapeDartSingle(f.filePath)}));`,
        )
      } else {
        lines.push(`${pad}request.fields[${escapeDartSingle(f.key)}] = ${escapeDartSingle(f.value)};`)
      }
    }
  } else {
    lines.push(
      `${pad}final request = http.Request(${escapeDartSingle(req.method)}, Uri.parse(${escapeDartSingle(req.url)}));`,
    )
    if (req.headers.length > 0) {
      lines.push(`${pad}request.headers.addAll({`)
      for (const h of req.headers) {
        lines.push(`${pad}${pad}${escapeDartSingle(h.key)}: ${escapeDartSingle(h.value)},`)
      }
      lines.push(`${pad}});`)
    }
    if (hasUrlencodedBody(req)) {
      lines.push(`${pad}request.bodyFields = {`)
      for (const p of req.urlencodedPairs) {
        lines.push(`${pad}${pad}${escapeDartSingle(p.key)}: ${escapeDartSingle(p.value)},`)
      }
      lines.push(`${pad}};`)
    } else if (hasBinaryBody(req)) {
      lines.push(`${pad}request.bodyBytes = File(${escapeDartSingle(req.binaryFilePath)}).readAsBytesSync();`)
    } else if (hasTextBody(req)) {
      lines.push(`${pad}request.body = ${escapeDartSingle(req.bodyText)};`)
    }
  }
  lines.push(`${pad}final response = await request.send();`)
  lines.push(`${pad}print('\${response.statusCode} \${await response.stream.bytesToString()}');`)
  lines.push('}')
  return lines.join('\n')
}

function genDartDio(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const hdrs = hasMultipartBody(req) ? headersWithoutContentType(req.headers) : req.headers
  const lines: string[] = [
    ...(hasBinaryBody(req) ? ["import 'dart:io';"] : []),
    "import 'package:dio/dio.dart';",
    '',
    'Future<void> main() async {',
    `${pad}final dio = Dio();`,
  ]
  if (hasMultipartBody(req)) {
    lines.push(`${pad}final data = FormData.fromMap({`)
    for (const f of req.multipartFields) {
      if (f.fieldType === 'file') {
        lines.push(
          `${pad}${pad}${escapeDartSingle(f.key)}: MultipartFile.fromFileSync(${escapeDartSingle(f.filePath)}, filename: ${escapeDartSingle(extractBaseName(f.filePath))}),`,
        )
      } else {
        lines.push(`${pad}${pad}${escapeDartSingle(f.key)}: ${escapeDartSingle(f.value)},`)
      }
    }
    lines.push(`${pad}});`)
  }
  lines.push(`${pad}final response = await dio.request(`)
  lines.push(`${pad}${pad}${escapeDartSingle(req.url)},`)
  lines.push(`${pad}${pad}options: Options(`)
  lines.push(`${pad}${pad}${pad}method: ${escapeDartSingle(req.method)},`)
  lines.push(`${pad}${pad}${pad}followRedirects: ${req.followRedirects ? 'true' : 'false'},`)
  if (req.includeTimeout) {
    lines.push(`${pad}${pad}${pad}receiveTimeout: const Duration(seconds: ${req.timeoutSeconds}),`)
  }
  if (hdrs.length > 0) {
    lines.push(`${pad}${pad}${pad}headers: {`)
    for (const h of hdrs) {
      lines.push(`${pad}${pad}${pad}${pad}${escapeDartSingle(h.key)}: ${escapeDartSingle(h.value)},`)
    }
    lines.push(`${pad}${pad}${pad}},`)
  }
  lines.push(`${pad}${pad}),`)
  if (hasMultipartBody(req)) {
    lines.push(`${pad}${pad}data: data,`)
  } else if (hasUrlencodedBody(req)) {
    lines.push(`${pad}${pad}data: {`)
    for (const p of req.urlencodedPairs) {
      lines.push(`${pad}${pad}${pad}${escapeDartSingle(p.key)}: ${escapeDartSingle(p.value)},`)
    }
    lines.push(`${pad}${pad}},`)
  } else if (hasBinaryBody(req)) {
    lines.push(`${pad}${pad}data: File(${escapeDartSingle(req.binaryFilePath)}).readAsBytesSync(),`)
  } else if (hasTextBody(req)) {
    lines.push(`${pad}${pad}data: ${escapeDartSingle(req.bodyText)},`)
  }
  lines.push(`${pad});`)
  lines.push(`${pad}print('\${response.statusCode} \${response.data}');`)
  lines.push('}')
  return lines.join('\n')
}

function genCLibcurl(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const isMp = hasMultipartBody(req)
  const isBin = hasBinaryBody(req)
  const hdrs = isMp ? headersWithoutContentType(req.headers) : req.headers
  const lines: string[] = [
    '#include <stdio.h>',
    ...(isBin ? ['#include <stdlib.h>'] : []),
    '#include <curl/curl.h>',
    '',
    'int main(void) {',
    `${pad}CURL *curl = curl_easy_init();`,
    `${pad}if (!curl) return 1;`,
    req.method === 'HEAD'
      ? `${pad}curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);`
      : `${pad}curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, ${escapeCString(req.method)});`,
    `${pad}curl_easy_setopt(curl, CURLOPT_URL, ${escapeCString(req.url)});`,
    `${pad}curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, ${req.followRedirects ? '1L' : '0L'});`,
  ]
  if (req.includeTimeout) {
    lines.push(`${pad}curl_easy_setopt(curl, CURLOPT_TIMEOUT, ${req.timeoutSeconds}L);`)
  }
  if (req.insecureTls) {
    lines.push(`${pad}curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 0L);`)
  }
  if (hdrs.length > 0) {
    lines.push(`${pad}struct curl_slist *headers = NULL;`)
    for (const h of hdrs) {
      lines.push(`${pad}headers = curl_slist_append(headers, ${escapeCString(`${h.key}: ${h.value}`)});`)
    }
    lines.push(`${pad}curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);`)
  }
  if (isMp) {
    lines.push(`${pad}curl_mime *mime = curl_mime_init(curl);`)
    lines.push(`${pad}curl_mimepart *part = NULL;`)
    for (const f of req.multipartFields) {
      lines.push(`${pad}part = curl_mime_addpart(mime);`)
      lines.push(`${pad}curl_mime_name(part, ${escapeCString(f.key)});`)
      if (f.fieldType === 'file') {
        lines.push(`${pad}curl_mime_filedata(part, ${escapeCString(f.filePath)});`)
        if (f.contentType) lines.push(`${pad}curl_mime_type(part, ${escapeCString(f.contentType)});`)
      } else {
        lines.push(`${pad}curl_mime_data(part, ${escapeCString(f.value)}, CURL_ZERO_TERMINATED);`)
      }
    }
    lines.push(`${pad}curl_easy_setopt(curl, CURLOPT_MIMEPOST, mime);`)
  } else if (isBin) {
    lines.push(`${pad}FILE *fp = fopen(${escapeCString(req.binaryFilePath)}, "rb");`)
    lines.push(`${pad}if (!fp) { curl_easy_cleanup(curl); return 1; }`)
    lines.push(`${pad}fseek(fp, 0, SEEK_END);`)
    lines.push(`${pad}long file_len = ftell(fp);`)
    lines.push(`${pad}fseek(fp, 0, SEEK_SET);`)
    lines.push(`${pad}unsigned char *bin_buf = (unsigned char *)malloc(file_len > 0 ? (size_t)file_len : 1);`)
    lines.push(`${pad}if (!bin_buf) { fclose(fp); curl_easy_cleanup(curl); return 1; }`)
    lines.push(`${pad}if (file_len > 0 && fread(bin_buf, 1, (size_t)file_len, fp) != (size_t)file_len) { free(bin_buf); fclose(fp); curl_easy_cleanup(curl); return 1; }`)
    lines.push(`${pad}fclose(fp);`)
    lines.push(`${pad}curl_easy_setopt(curl, CURLOPT_POSTFIELDS, bin_buf);`)
    lines.push(`${pad}curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)file_len);`)
  } else if (hasUrlencodedBody(req)) {
    lines.push(
      `${pad}curl_easy_setopt(curl, CURLOPT_POSTFIELDS, ${escapeCString(encodeUrlencoded(req.urlencodedPairs))});`,
    )
  } else if (hasTextBody(req)) {
    lines.push(`${pad}curl_easy_setopt(curl, CURLOPT_POSTFIELDS, ${escapeCString(req.bodyText)});`)
  } else if (methodRequiresBody(req.method)) {
    lines.push(`${pad}curl_easy_setopt(curl, CURLOPT_POSTFIELDS, "");`)
    lines.push(`${pad}curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, 0L);`)
  }
  lines.push(`${pad}CURLcode res = curl_easy_perform(curl);`)
  if (isMp) lines.push(`${pad}curl_mime_free(mime);`)
  if (isBin) lines.push(`${pad}free(bin_buf);`)
  if (hdrs.length > 0) lines.push(`${pad}curl_slist_free_all(headers);`)
  lines.push(`${pad}curl_easy_cleanup(curl);`)
  lines.push(`${pad}return res == CURLE_OK ? 0 : 1;`)
  lines.push('}')
  return lines.join('\n')
}

function genOcamlCohttp(req: NormalizedSnippetRequest): string {
  const lines: string[] = [
    'open Lwt',
    'open Cohttp',
    'open Cohttp_lwt_unix',
    '',
    'let body =',
    `  let uri = Uri.of_string ${escapeOcamlString(req.url)} in`,
    `  let headers = Header.init ()`,
  ]
  for (const h of req.headers) {
    lines.push(`    |> fun h -> Header.add h ${escapeOcamlString(h.key)} ${escapeOcamlString(h.value)}`)
  }
  lines.push('  in')
  if (hasUrlencodedBody(req)) {
    lines.push(
      `  let req_body = Cohttp_lwt.Body.of_string ${escapeOcamlString(encodeUrlencoded(req.urlencodedPairs))} in`,
    )
  } else if (hasTextBody(req)) {
    lines.push(`  let req_body = Cohttp_lwt.Body.of_string ${escapeOcamlString(req.bodyText)} in`)
  } else {
    lines.push('  let req_body = Cohttp_lwt.Body.empty in')
  }
  lines.push(
    `  Client.call ~headers ~body:req_body (Code.method_of_string ${escapeOcamlString(req.method)}) uri >>= fun (_resp, body) ->`,
  )
  lines.push('  Cohttp_lwt.Body.to_string body')
  lines.push('')
  lines.push('let () = print_endline (Lwt_main.run body)')
  return lines.join('\n')
}

function genRHttr(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = ['library(httr)', '']
  const args: string[] = [escapeRString(req.method), escapeRString(req.url)]
  if (req.headers.length > 0) {
    const hdrs = req.headers.map((h) => `${escapeRString(h.key)} = ${escapeRString(h.value)}`).join(', ')
    args.push(`add_headers(${hdrs})`)
  }
  if (hasMultipartBody(req)) {
    const fields = req.multipartFields.map((f) =>
      f.fieldType === 'file'
        ? `${escapeRString(f.key)} = upload_file(${escapeRString(f.filePath)})`
        : `${escapeRString(f.key)} = ${escapeRString(f.value)}`,
    )
    args.push(`body = list(${fields.join(', ')}), encode = "multipart"`)
  } else if (hasUrlencodedBody(req)) {
    const body = req.urlencodedPairs.map((p) => `${escapeRString(p.key)} = ${escapeRString(p.value)}`).join(', ')
    args.push(`body = list(${body}), encode = "form"`)
  } else if (hasBinaryBody(req)) {
    args.push(`body = upload_file(${escapeRString(req.binaryFilePath)})`)
  } else if (hasTextBody(req)) {
    args.push(`body = ${escapeRString(req.bodyText)}`)
  }
  if (req.includeTimeout) args.push(`timeout(${req.timeoutSeconds})`)
  if (req.insecureTls) args.push('config(ssl_verifypeer = 0L)')
  lines.push('response <- VERB(')
  for (let i = 0; i < args.length; i += 1) {
    const comma = i < args.length - 1 ? ',' : ''
    lines.push(`${pad}${args[i]}${comma}`)
  }
  lines.push(')')
  lines.push('cat(content(response, "text", encoding = "UTF-8"))')
  return lines.join('\n')
}

function genRRCurl(req: NormalizedSnippetRequest): string {
  const lines: string[] = ['library(RCurl)', '']
  if (req.headers.length > 0) {
    lines.push(
      `headers <- c(${req.headers.map((h) => `${escapeRString(h.key)} = ${escapeRString(h.value)}`).join(', ')})`,
    )
  } else {
    lines.push('headers <- c()')
  }
  const optsParts: string[] = [
    `customrequest = ${escapeRString(req.method)}`,
    'httpheader = headers',
    `followlocation = ${req.followRedirects ? 'TRUE' : 'FALSE'}`,
  ]
  if (req.includeTimeout) optsParts.push(`timeout = ${req.timeoutSeconds}`)
  if (req.insecureTls) optsParts.push('ssl.verifypeer = FALSE')
  if (hasUrlencodedBody(req)) {
    optsParts.push(`postfields = ${escapeRString(encodeUrlencoded(req.urlencodedPairs))}`)
  } else if (hasTextBody(req)) {
    optsParts.push(`postfields = ${escapeRString(req.bodyText)}`)
  }
  lines.push(
    `res <- getURL(${escapeRString(req.url)}, .opts = list(${optsParts.join(', ')}))`,
  )
  lines.push('cat(res)')
  return lines.join('\n')
}

function genHttpRaw(req: NormalizedSnippetRequest): string {
  const parts = parseUrlParts(req.url)
  const lines: string[] = [`${req.method} ${parts.pathWithQuery} HTTP/1.1`, `Host: ${parts.host}`]
  for (const h of req.headers) {
    if (h.key.toLowerCase() === 'host') continue
    lines.push(`${h.key}: ${h.value}`)
  }
  lines.push('')
  if (hasUrlencodedBody(req)) {
    lines.push(encodeUrlencoded(req.urlencodedPairs))
  } else if (hasMultipartBody(req)) {
    for (const f of req.multipartFields) {
      lines.push(
        f.fieldType === 'file' ? `--boundary\n${f.key}: @${f.filePath}` : `--boundary\n${f.key}: ${f.value}`,
      )
    }
  } else if (hasBinaryBody(req)) {
    lines.push(`<binary file: ${req.binaryFilePath}>`)
  } else if (hasTextBody(req)) {
    lines.push(req.bodyText)
  }
  return lines.join('\n')
}

// ---------- WebSocket Generators (6 targets) ----------

function genWsWebsocat(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const parts: string[] = ['websocat']
  if (req.insecureTls) parts[0] += ' -k'
  for (const h of req.headers) {
    parts.push(`-H ${escapePosixSingle(`${h.key}: ${h.value}`)}`)
  }
  parts.push(escapePosixSingle(req.url))
  const cmd = formatLineJoin(parts, opts, '\\')
  if (req.wsMessage) {
    return `printf '%s\\n' ${escapePosixSingle(req.wsMessage)} | ${cmd}`
  }
  return cmd
}

function genWsJs(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    `const ws = new WebSocket(${escapeJsString(req.url)})`,
    'ws.addEventListener("open", () => {',
    ...(req.wsMessage
      ? [`${pad}ws.send(${escapeJsString(req.wsMessage)})`]
      : [`${pad}console.log("connected")`]),
    '})',
    'ws.addEventListener("message", (event) => {',
    `${pad}console.log("received:", event.data)`,
    '})',
    'ws.addEventListener("close", (event) => {',
    `${pad}console.log("closed:", event.code, event.reason)`,
    '})',
  ]
  return lines.join('\n')
}

function genWsNode(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = ["import WebSocket from 'ws'", '']
  if (req.headers.length > 0 || req.insecureTls) {
    lines.push(`const ws = new WebSocket(${escapeJsString(req.url)}, {`)
    if (req.headers.length > 0) {
      lines.push(`${pad}headers: {`)
      for (const h of req.headers) {
        lines.push(`${pad}${pad}${escapeJsString(h.key)}: ${escapeJsString(h.value)},`)
      }
      lines.push(`${pad}},`)
    }
    if (req.insecureTls) lines.push(`${pad}rejectUnauthorized: false,`)
    lines.push('})')
  } else {
    lines.push(`const ws = new WebSocket(${escapeJsString(req.url)})`)
  }
  lines.push("ws.on('open', () => {")
  if (req.wsMessage) lines.push(`${pad}ws.send(${escapeJsString(req.wsMessage)})`)
  lines.push(`${pad}console.log('connected')`)
  lines.push('})')
  lines.push("ws.on('message', (data) => console.log('received:', data.toString()))")
  return lines.join('\n')
}

function genWsPython(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = ['import asyncio', 'import websockets', '', 'async def main():']
  if (req.headers.length > 0) {
    lines.push(`${pad}headers = {`)
    for (const h of req.headers) {
      lines.push(`${pad}${pad}${escapePythonDouble(h.key)}: ${escapePythonDouble(h.value)},`)
    }
    lines.push(`${pad}}`)
    lines.push(`${pad}async with websockets.connect(${escapePythonDouble(req.url)}, additional_headers=headers) as ws:`)
  } else {
    lines.push(`${pad}async with websockets.connect(${escapePythonDouble(req.url)}) as ws:`)
  }
  if (req.wsMessage) lines.push(`${pad}${pad}await ws.send(${escapePythonDouble(req.wsMessage)})`)
  lines.push(`${pad}${pad}reply = await ws.recv()`)
  lines.push(`${pad}${pad}print(reply)`)
  lines.push('', 'asyncio.run(main())')
  return lines.join('\n')
}

function genWsGo(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    'package main',
    '',
    'import (',
    `${pad}"fmt"`,
    `${pad}"net/http"`,
    `${pad}"github.com/gorilla/websocket"`,
    ')',
    '',
    'func main() {',
    `${pad}headers := http.Header{}`,
  ]
  for (const h of req.headers) {
    lines.push(`${pad}headers.Set(${escapeGoString(h.key)}, ${escapeGoString(h.value)})`)
  }
  lines.push(`${pad}conn, _, err := websocket.DefaultDialer.Dial(${escapeGoString(req.url)}, headers)`)
  lines.push(`${pad}if err != nil { panic(err) }`)
  lines.push(`${pad}defer conn.Close()`)
  if (req.wsMessage) {
    const msgType = req.wsFrameType === 'binary' ? 'websocket.BinaryMessage' : 'websocket.TextMessage'
    lines.push(`${pad}if err := conn.WriteMessage(${msgType}, []byte(${escapeGoString(req.wsMessage)})); err != nil { panic(err) }`)
  }
  lines.push(`${pad}_, message, err := conn.ReadMessage()`)
  lines.push(`${pad}if err != nil { panic(err) }`)
  lines.push(`${pad}fmt.Println(string(message))`)
  lines.push('}')
  return lines.join('\n')
}

function genWsJava(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    'import java.net.URI;',
    'import java.net.http.HttpClient;',
    'import java.net.http.WebSocket;',
    'import java.util.concurrent.CompletionStage;',
    '',
    'WebSocket.Builder builder = HttpClient.newHttpClient().newWebSocketBuilder();',
  ]
  for (const h of headersForJdk(req.headers)) {
    lines.push(`builder.header("${escapeDoubleQuoted(h.key)}", "${escapeDoubleQuoted(h.value)}");`)
  }
  lines.push(
    `WebSocket ws = builder.buildAsync(URI.create("${escapeDoubleQuoted(req.url)}"), new WebSocket.Listener() {`,
  )
  lines.push(`${pad}@Override`)
  lines.push(`${pad}public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {`)
  lines.push(`${pad}${pad}System.out.println("received: " + data);`)
  lines.push(`${pad}${pad}return WebSocket.Listener.super.onText(webSocket, data, last);`)
  lines.push(`${pad}}`)
  lines.push('}).join();')
  if (req.wsMessage) {
    lines.push(`ws.sendText("${escapeDoubleQuoted(req.wsMessage)}", true).join();`)
  }
  return lines.join('\n')
}

// ---------- gRPC Generators (5 targets) ----------

function genGrpcGrpcurl(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const parts: string[] = ['grpcurl']
  if (req.grpcPlaintext) parts[0] += ' -plaintext'
  if (req.includeTimeout) parts[0] += ` -max-time ${req.timeoutSeconds}`
  for (const h of req.grpcMetadata) {
    parts.push(`-H ${escapePosixSingle(`${h.key}: ${h.value}`)}`)
  }
  parts.push(`-d ${escapePosixSingle(req.grpcMessageJson)}`)
  parts.push(`${escapePosixSingle(req.grpcEndpoint)} ${escapePosixSingle(req.grpcFullMethod)}`)
  return formatLineJoin(parts, opts, '\\')
}

function genGrpcGo(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    'package main',
    '',
    'import (',
    `${pad}"context"`,
    `${pad}"fmt"`,
    ...(req.includeTimeout ? [`${pad}"time"`] : []),
    `${pad}"google.golang.org/grpc"`,
    ...(req.grpcPlaintext ? [`${pad}"google.golang.org/grpc/credentials/insecure"`] : []),
    ...(req.grpcMetadata.length > 0 ? [`${pad}"google.golang.org/grpc/metadata"`] : []),
    ')',
    '',
    'func main() {',
    `${pad}conn, err := grpc.NewClient(`,
    `${pad}${pad}${escapeGoString(req.grpcEndpoint)},`,
    req.grpcPlaintext
      ? `${pad}${pad}grpc.WithTransportCredentials(insecure.NewCredentials()),`
      : `${pad}${pad}grpc.WithTransportCredentials(nil), // configure TLS credentials`,
    `${pad})`,
    `${pad}if err != nil { panic(err) }`,
    `${pad}defer conn.Close()`,
    req.includeTimeout
      ? `${pad}ctx, cancel := context.WithTimeout(context.Background(), ${req.timeoutSeconds}*time.Second)\n${pad}defer cancel()`
      : `${pad}ctx := context.Background()`,
  ]
  if (req.grpcMetadata.length > 0) {
    const pairs = req.grpcMetadata.map((m) => `${escapeGoString(m.key)}, ${escapeGoString(m.value)}`).join(', ')
    lines.push(`${pad}ctx = metadata.AppendToOutgoingContext(ctx, ${pairs})`)
  }
  lines.push(`${pad}// Invoke ${req.grpcFullMethod} (${req.grpcCallType}) using generated stub`)
  lines.push(`${pad}// Payload JSON: ${req.grpcMessageJson.replace(/\r?\n/g, ' ')}`)
  lines.push(`${pad}fmt.Println("Ready to call ${req.grpcFullMethod}", conn != nil, ctx != nil)`)
  lines.push('}')
  return lines.join('\n')
}

function genGrpcPython(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    'import json',
    'import grpc',
    '',
    `payload = json.loads(${escapePythonDouble(req.grpcMessageJson)})`,
  ]
  if (req.grpcMetadata.length > 0) {
    lines.push('metadata = [')
    for (const m of req.grpcMetadata) {
      lines.push(`${pad}(${escapePythonDouble(m.key)}, ${escapePythonDouble(m.value)}),`)
    }
    lines.push(']')
  } else {
    lines.push('metadata = []')
  }
  lines.push(
    req.grpcPlaintext
      ? `with grpc.insecure_channel(${escapePythonDouble(req.grpcEndpoint)}) as channel:`
      : `with grpc.secure_channel(${escapePythonDouble(req.grpcEndpoint)}, grpc.ssl_channel_credentials()) as channel:`,
  )
  lines.push(`${pad}# Service/Method: ${req.grpcFullMethod} (${req.grpcCallType})`)
  lines.push(`${pad}# Stub invocation example using generated protobuf module:`)
  const timeoutArg = req.includeTimeout ? `, timeout=${req.timeoutSeconds}` : ''
  lines.push(`${pad}# response = stub.${req.grpcMethod}(request_msg, metadata=metadata${timeoutArg})`)
  lines.push(`${pad}print(channel, payload, metadata)`)
  return lines.join('\n')
}

function genGrpcNode(req: NormalizedSnippetRequest): string {
  const lines: string[] = [
    "import * as grpc from '@grpc/grpc-js'",
    '',
    `const target = ${escapeJsString(req.grpcEndpoint)}`,
    req.grpcPlaintext
      ? 'const creds = grpc.credentials.createInsecure()'
      : 'const creds = grpc.credentials.createSsl()',
    'const metadata = new grpc.Metadata()',
  ]
  for (const m of req.grpcMetadata) {
    lines.push(`metadata.add(${escapeJsString(m.key)}, ${escapeJsString(m.value)})`)
  }
  lines.push(`const payload = ${req.grpcMessageJson}`)
  lines.push(`// Invoke ${req.grpcFullMethod} (${req.grpcCallType}) with your loaded proto client:`)
  lines.push(`// client.${req.grpcMethod}(payload, metadata, (err, response) => console.log(err || response))`)
  lines.push('console.log({ target, creds, payload })')
  return lines.join('\n')
}

function genGrpcJava(req: NormalizedSnippetRequest, opts: CodeSnippetOptions): string {
  const pad = indentUnit(opts.indent)
  const lines: string[] = [
    'import io.grpc.ManagedChannel;',
    'import io.grpc.ManagedChannelBuilder;',
    ...(req.grpcMetadata.length > 0 ? ['import io.grpc.Metadata;'] : []),
    '',
    `ManagedChannel channel = ManagedChannelBuilder.forTarget("${escapeDoubleQuoted(req.grpcEndpoint)}")`,
    ...(req.grpcPlaintext ? [`${pad}.usePlaintext()`] : []),
    `${pad}.build();`,
  ]
  if (req.grpcMetadata.length > 0) {
    lines.push('Metadata metadata = new Metadata();')
    for (const m of req.grpcMetadata) {
      lines.push(
        `metadata.put(Metadata.Key.of("${escapeDoubleQuoted(m.key)}", Metadata.ASCII_STRING_MARSHALLER), "${escapeDoubleQuoted(m.value)}");`,
      )
    }
  }
  lines.push(`// Service/Method: ${req.grpcFullMethod} (${req.grpcCallType})`)
  lines.push(`// Payload JSON: ${req.grpcMessageJson.replace(/\r?\n/g, ' ')}`)
  lines.push('channel.shutdown();')
  return lines.join('\n')
}

type GeneratorFn = (req: NormalizedSnippetRequest, opts: CodeSnippetOptions) => string

const GENERATORS: Record<string, GeneratorFn> = {
  // HTTP / GraphQL / SSE (40 targets)
  curl_bash: genCurlBash,
  curl_cmd: genCurlCmd,
  curl_powershell: genCurlPowerShell,
  httpie: genHttpie,
  wget: genWget,
  powershell_restmethod: genPowerShellRestMethod,
  python_requests: genPythonRequests,
  python_httpx: genPythonHttpx,
  python_http_client: genPythonHttpClient,
  java_okhttp: genJavaOkHttp,
  java_httpclient: genJavaHttpClient,
  java_unirest: genJavaUnirest,
  js_fetch: (req, opts) => genJsFetchBody(req, opts, false, false),
  js_jquery: genJsJquery,
  js_xhr: genJsXhr,
  node_fetch: (req, opts) => genJsFetchBody(req, opts, false, true),
  node_axios: genNodeAxios,
  node_native: genNodeNative,
  node_request: genNodeRequest,
  node_unirest: genNodeUnirest,
  ts_fetch: (req, opts) => genJsFetchBody(req, opts, true, false),
  go_native: genGoNative,
  rust_reqwest: genRustReqwest,
  php_curl: genPhpCurl,
  php_guzzle: genPhpGuzzle,
  php_http_request2: (req) => genPhpHttpRequest2(req),
  php_pecl_http: (req) => genPhpPeclHttp(req),
  csharp_httpclient: genCSharpHttpClient,
  csharp_restsharp: genCSharpRestSharp,
  kotlin_okhttp: genKotlinOkHttp,
  swift_urlsession: genSwiftUrlSession,
  objc_nsurlsession: genObjcNsUrlSession,
  ruby_net_http: (req) => genRubyNetHttp(req),
  dart_http: genDartHttp,
  dart_dio: genDartDio,
  c_libcurl: genCLibcurl,
  ocaml_cohttp: (req) => genOcamlCohttp(req),
  r_httr: genRHttr,
  r_rcurl: (req) => genRRCurl(req),
  http_raw: (req) => genHttpRaw(req),

  // WebSocket (6 targets)
  ws_websocat: genWsWebsocat,
  ws_js: genWsJs,
  ws_node: genWsNode,
  ws_python: genWsPython,
  ws_go: genWsGo,
  ws_java: genWsJava,

  // gRPC (5 targets)
  grpc_grpcurl: genGrpcGrpcurl,
  grpc_go: genGrpcGo,
  grpc_python: genGrpcPython,
  grpc_node: (req) => genGrpcNode(req),
  grpc_java: genGrpcJava,
}

export function generateCodeSnippet(
  state: SnippetRequestState,
  targetId: string,
  partialOptions?: Partial<CodeSnippetOptions>,
  varContext?: SnippetVariableContext,
): CodeSnippetResult {
  const opts: CodeSnippetOptions = { ...DEFAULT_CODE_SNIPPET_OPTIONS, ...partialOptions }
  const req = normalizeSnippetRequest(state, opts, varContext)
  const expectedGroup = req.protocolGroup
  const candidate = TARGET_BY_ID.get(targetId)
  const target =
    candidate && candidate.protocolGroup === expectedGroup
      ? candidate
      : (TARGET_BY_ID.get(getDefaultTargetIdForProtocol(state.protocol)) as CodeSnippetTargetMeta)
  const generator = GENERATORS[target.id] ?? genCurlBash
  return {
    target,
    code: generator(req, opts),
    hasMaskedSecrets: req.hasMaskedSecrets,
    resolvedVarCount: req.resolvedVarCount,
    warningKey: req.warningKey,
  }
}

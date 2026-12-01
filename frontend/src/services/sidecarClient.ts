import { getSidecarConnection, type SidecarConnection } from './desktopBridge.ts'

export class PortConflictError extends Error {
  port: number
  suggestedPort: number | null

  constructor(port: number, suggestedPort: number | null, message: string) {
    super(message)
    this.name = 'PortConflictError'
    this.port = port
    this.suggestedPort = suggestedPort
  }
}

export class SidecarApiError extends Error {
  status: number
  detail: unknown

  constructor(status: number, message: string, detail: unknown = null) {
    super(message)
    this.name = 'SidecarApiError'
    this.status = status
    this.detail = detail
  }
}

export interface ProjectEnvironmentItem {
  id: string
  name: string
  base_url?: string
  variables?: Record<string, string>
  secret_keys?: string[]
  [key: string]: unknown
}

export interface ProjectConfig {
  schema_version?: number
  name: string
  code: string
  base_path?: string
  default_port?: number
  lan_enabled?: boolean
  proxy_target?: string | null
  proxy_enabled?: boolean
  environments?: ProjectEnvironmentItem[]
  [key: string]: unknown
}

export interface ParseErrorItem {
  file: string
  message: string
}

export interface WorkspaceSummary {
  id: number
  name: string
  folder_path: string
  running: boolean
  effective_port: number
  effective_lan: boolean
  local_port_override?: number | null
  lan_override?: number | boolean | null
  project: ProjectConfig
  parse_errors: ParseErrorItem[]
}

export interface StubMeta {
  schema_version?: number
  id?: string
  slug: string
  name: string
  is_default?: boolean
  enabled?: boolean
  priority?: number
  status_code?: number
  response_format?: string
  headers?: Record<string, string>
  match_rules?: Array<Record<string, unknown>>
  delay_ms?: number
  body_file?: string
  response_body?: string
  [key: string]: unknown
}

export interface ApiDefinition {
  schema_version?: number
  id?: string
  slug: string
  name: string
  method: string
  path: string
  match_type?: string
  priority?: number
  enabled?: boolean
  description?: string
  directory_path?: string
  assertions?: Record<string, unknown> | null
  stubs: StubMeta[]
  [key: string]: unknown
}

export interface WorkspaceTreeResponse {
  project: ProjectConfig
  directories: Array<{ path: string; name: string }>
  apis: ApiDefinition[]
  parse_errors: ParseErrorItem[]
}

export interface ProxySendRequest {
  workspace_id?: number | null
  method: string
  url: string
  headers?: Record<string, string>
  body?: string
  env_id?: string | null
}

export interface ProxySendResponse {
  status_code: number
  headers: Record<string, string>
  body_text: string
  latency_ms: number
}

export interface TrafficLogEntry {
  id?: number
  workspace_id: number
  method: string
  path: string
  query_params?: Record<string, string> | string
  status_code: number
  match_source: string
  matched_api_slug?: string | null
  matched_stub_slug?: string | null
  latency_ms: number
  request_headers?: Record<string, string> | string
  request_body?: string
  response_headers?: Record<string, string> | string
  response_body?: string
  created_at?: string
}

export interface RuntimeSettings {
  outbound_denylist: string[]
  log_retention_days: number
  log_max_rows: number
  language: 'zh-CN' | 'en-US' | string
}

export interface SidecarClientOptions {
  getConnection?: () => Promise<SidecarConnection>
  fetchFn?: typeof fetch
  eventSourceFactory?: (url: string) => EventSource
}

function parseErrorPayload(status: number, bodyText: string): Error {
  let parsed: unknown = null
  try {
    parsed = bodyText ? JSON.parse(bodyText) : null
  } catch {
    parsed = null
  }

  const record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  const detail = record && 'detail' in record ? record.detail : record
  if (status === 409 && detail && typeof detail === 'object') {
    const d = detail as Record<string, unknown>
    if (d.error === 'PORT_IN_USE' && typeof d.port === 'number') {
      const suggested = typeof d.suggested_port === 'number' ? d.suggested_port : null
      const msg = typeof d.message === 'string' ? d.message : `Port ${d.port} is already in use`
      return new PortConflictError(d.port, suggested, msg)
    }
  }

  let message = `HTTP ${status}`
  if (typeof detail === 'string') {
    message = detail
  } else if (detail && typeof detail === 'object' && typeof (detail as Record<string, unknown>).message === 'string') {
    message = (detail as Record<string, unknown>).message as string
  } else if (bodyText) {
    message = bodyText.slice(0, 300)
  }
  return new SidecarApiError(status, message, detail)
}

export class SidecarClient {
  private readonly getConn: () => Promise<SidecarConnection>
  private readonly fetchFn: typeof fetch
  private readonly eventSourceFactory: (url: string) => EventSource

  constructor(options: SidecarClientOptions = {}) {
    this.getConn = options.getConnection ?? getSidecarConnection
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init))
    this.eventSourceFactory =
      options.eventSourceFactory ?? ((url) => new globalThis.EventSource(url))
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    requireAuth = true,
  ): Promise<T> {
    const conn = await this.getConn()
    if (!conn.port) {
      throw new SidecarApiError(0, 'Sidecar port unavailable')
    }
    const headers = new Headers(init.headers)
    if (requireAuth && conn.token) {
      headers.set('X-Sidecar-Token', conn.token)
    }
    if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }
    const url = `http://127.0.0.1:${conn.port}${path}`
    const resp = await this.fetchFn(url, { ...init, headers })
    const text = await resp.text()
    if (!resp.ok) {
      throw parseErrorPayload(resp.status, text)
    }
    if (!text) return undefined as T
    return JSON.parse(text) as T
  }

  health(): Promise<{ status: string; pid: number }> {
    return this.request('/health', { method: 'GET' }, false)
  }

  listWorkspaces(): Promise<{ items: WorkspaceSummary[] }> {
    return this.request('/api/control/workspaces', { method: 'GET' })
  }

  initDemoWorkspace(): Promise<{ items: WorkspaceSummary[]; created: boolean }> {
    return this.request('/api/control/workspaces/init-demo', { method: 'POST' })
  }

  createWorkspace(payload: {
    name: string
    folder_path: string
    code?: string
    default_port?: number
    base_path?: string
    lan_enabled?: boolean
  }): Promise<WorkspaceSummary> {
    return this.request('/api/control/workspaces/create', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  }

  openWorkspace(folder_path: string): Promise<WorkspaceSummary> {
    return this.request('/api/control/workspaces/open', {
      method: 'POST',
      body: JSON.stringify({ folder_path }),
    })
  }

  updateWorkspaceProject(workspaceId: number, project: Partial<ProjectConfig>): Promise<WorkspaceSummary> {
    return this.request(`/api/control/workspaces/${workspaceId}/project`, {
      method: 'PUT',
      body: JSON.stringify(project),
    })
  }

  updateWorkspacePort(
    workspaceId: number,
    payload: { port: number; lan_enabled?: boolean; persist_to_project?: boolean },
  ): Promise<WorkspaceSummary> {
    return this.request(`/api/control/workspaces/${workspaceId}/port`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    })
  }

  startWorkspace(workspaceId: number): Promise<{ workspace_id: number; port: number; lan_enabled: boolean; running: boolean }> {
    return this.request(`/api/control/workspaces/${workspaceId}/start`, { method: 'POST' })
  }

  stopWorkspace(workspaceId: number): Promise<{ workspace_id: number; running: boolean }> {
    return this.request(`/api/control/workspaces/${workspaceId}/stop`, { method: 'POST' })
  }

  getWorkspaceTree(workspaceId: number): Promise<WorkspaceTreeResponse> {
    return this.request(`/api/control/workspaces/${workspaceId}/tree`, { method: 'GET' })
  }

  createApi(workspaceId: number, payload: Record<string, unknown>): Promise<ApiDefinition> {
    return this.request(`/api/control/workspaces/${workspaceId}/apis`, {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  }

  updateApi(workspaceId: number, slug: string, payload: Record<string, unknown>): Promise<ApiDefinition> {
    return this.request(`/api/control/workspaces/${workspaceId}/apis/${encodeURIComponent(slug)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    })
  }

  deleteApi(workspaceId: number, slug: string): Promise<{ deleted: boolean; slug: string }> {
    return this.request(`/api/control/workspaces/${workspaceId}/apis/${encodeURIComponent(slug)}`, {
      method: 'DELETE',
    })
  }

  updateStub(
    workspaceId: number,
    apiSlug: string,
    stubSlug: string,
    payload: Record<string, unknown>,
  ): Promise<StubMeta> {
    return this.request(
      `/api/control/workspaces/${workspaceId}/apis/${encodeURIComponent(apiSlug)}/stubs/${encodeURIComponent(stubSlug)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
    )
  }

  deleteStub(workspaceId: number, apiSlug: string, stubSlug: string): Promise<{ deleted: boolean; stub_slug: string }> {
    return this.request(
      `/api/control/workspaces/${workspaceId}/apis/${encodeURIComponent(apiSlug)}/stubs/${encodeURIComponent(stubSlug)}`,
      { method: 'DELETE' },
    )
  }

  importIntoWorkspace(
    workspaceId: number,
    format: 'curl' | 'har' | 'openapi' | 'simmock',
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/control/workspaces/${workspaceId}/import/${format}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  }

  exportWorkspace(workspaceId: number, format: 'simmock' | 'openapi'): Promise<Record<string, unknown>> {
    return this.request(`/api/control/workspaces/${workspaceId}/export/${format}`, {
      method: 'GET',
    })
  }

  proxySend(payload: ProxySendRequest): Promise<ProxySendResponse> {
    return this.request('/api/control/proxy-send', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  }

  getDebugHistory(workspaceId?: number | null, limit = 50): Promise<{ items: Array<Record<string, unknown>> }> {
    const qs = new URLSearchParams()
    if (workspaceId != null) qs.set('workspace_id', String(workspaceId))
    qs.set('limit', String(limit))
    return this.request(`/api/control/debug-history?${qs.toString()}`, { method: 'GET' })
  }

  deleteDebugHistory(itemId: number): Promise<{ deleted: boolean }> {
    return this.request(`/api/control/debug-history/${itemId}`, { method: 'DELETE' })
  }

  saveStubFromResponse(
    workspaceId: number,
    apiSlug: string,
    payload: {
      slug?: string
      name?: string
      status_code: number
      response_headers?: Record<string, string>
      response_body: string
      response_format?: string
      is_default?: boolean
    },
  ): Promise<StubMeta> {
    return this.request(
      `/api/control/workspaces/${workspaceId}/apis/${encodeURIComponent(apiSlug)}/stubs/from-response`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    )
  }

  getLogs(params: {
    workspace_id?: number | null
    match_source?: string
    method?: string
    path_contains?: string
    limit?: number
    offset?: number
  } = {}): Promise<{ items: TrafficLogEntry[]; total?: number }> {
    const qs = new URLSearchParams()
    if (params.workspace_id != null) qs.set('workspace_id', String(params.workspace_id))
    if (params.match_source) qs.set('match_source', params.match_source)
    if (params.method) qs.set('method', params.method)
    if (params.path_contains) qs.set('path_contains', params.path_contains)
    if (params.limit != null) qs.set('limit', String(params.limit))
    if (params.offset != null) qs.set('offset', String(params.offset))
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return this.request(`/api/control/logs${suffix}`, { method: 'GET' })
  }

  clearLogs(workspaceId?: number | null): Promise<{ deleted: number }> {
    const suffix = workspaceId != null ? `?workspace_id=${workspaceId}` : ''
    return this.request(`/api/control/logs${suffix}`, { method: 'DELETE' })
  }

  getSettings(): Promise<RuntimeSettings> {
    return this.request('/api/control/settings', { method: 'GET' })
  }

  updateSettings(payload: Partial<RuntimeSettings>): Promise<RuntimeSettings> {
    return this.request('/api/control/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    })
  }

  async requestSseTicket(): Promise<string> {
    const res = await this.request<{ ticket: string }>('/api/control/sse-ticket', {
      method: 'POST',
    })
    return res.ticket
  }

  async openTrafficStream(): Promise<EventSource> {
    const conn = await this.getConn()
    if (!conn.port) {
      throw new SidecarApiError(0, 'Sidecar port unavailable')
    }
    const ticket = await this.requestSseTicket()
    const streamUrl = `http://127.0.0.1:${conn.port}/api/control/traffic/stream?ticket=${encodeURIComponent(ticket)}`
    return this.eventSourceFactory(streamUrl)
  }
}

export const sidecarClient = new SidecarClient()

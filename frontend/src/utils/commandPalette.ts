export type CommandActionId =
  | 'toggle-theme'
  | 'toggle-sidebar'
  | 'toggle-traffic'
  | 'open-curl-import'
  | 'open-env-manager'
  | 'open-import-export'

export interface CommandPaletteItem {
  id: string
  kind: 'api' | 'workspace' | 'action'
  title: string
  subtitle: string
  method?: string
  workspaceId?: number
  apiSlug?: string
  actionId?: CommandActionId
  searchHaystack: string
}

export function buildCommandItems(input: {
  workspaces: Array<{ id: number; name: string; effective_port: number; running: boolean }>
  apis: Array<{ slug: string; name: string; method: string; path: string }>
}): CommandPaletteItem[] {
  const items: CommandPaletteItem[] = []

  for (const api of input.apis) {
    items.push({
      id: `api:${api.slug}`,
      kind: 'api',
      title: api.name || api.path,
      subtitle: `${api.method.toUpperCase()} ${api.path}`,
      method: api.method.toUpperCase(),
      apiSlug: api.slug,
      searchHaystack: `${api.method} ${api.path} ${api.name} ${api.slug}`.toLowerCase(),
    })
  }

  for (const ws of input.workspaces) {
    items.push({
      id: `ws:${ws.id}`,
      kind: 'workspace',
      title: ws.name,
      subtitle: `:${ws.effective_port} (${ws.running ? 'running' : 'stopped'})`,
      workspaceId: ws.id,
      searchHaystack: `${ws.name} :${ws.effective_port} workspace`.toLowerCase(),
    })
  }

  const actions: Array<{ id: CommandActionId; title: string; subtitle: string; keywords: string }> = [
    { id: 'toggle-theme', title: 'Toggle Light / Dark Theme', subtitle: 'Appearance', keywords: 'theme dark light appearance' },
    { id: 'toggle-sidebar', title: 'Toggle Workspace Sidebar', subtitle: 'Layout', keywords: 'sidebar collapse tree' },
    { id: 'toggle-traffic', title: 'Toggle Live Traffic Drawer', subtitle: 'Debug', keywords: 'traffic stream drawer' },
    { id: 'open-curl-import', title: 'Import cURL Command', subtitle: 'Import', keywords: 'curl import paste' },
    { id: 'open-import-export', title: 'Import / Export Collection', subtitle: 'Import/Export', keywords: 'openapi har simmock export import' },
    { id: 'open-env-manager', title: 'Manage Environments & Keychain Secrets', subtitle: 'Environments', keywords: 'env secret variables keychain' },
  ]

  for (const act of actions) {
    items.push({
      id: `action:${act.id}`,
      kind: 'action',
      title: act.title,
      subtitle: act.subtitle,
      actionId: act.id,
      searchHaystack: `${act.title} ${act.subtitle} ${act.keywords}`.toLowerCase(),
    })
  }

  return items
}

export function filterCommandItems(items: CommandPaletteItem[], query: string): CommandPaletteItem[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  if (tokens.length === 0) return items
  return items.filter((item) => tokens.every((tok) => item.searchHaystack.includes(tok)))
}

export function moveCommandIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return 0
  return (((current + delta) % total) + total) % total
}

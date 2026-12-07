import type {
  BankOperationSpec,
  BankOperationType,
  BankVariableSpec,
  DataSourceSpec,
  DataSourceType,
  EnvVariableSpec,
  EnvironmentScope,
  EnvironmentSpec,
} from '../types/contracts.ts'

const ENV_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/
const ENTITY_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

function pickUniqueIdentifier(
  base: string,
  existing: Iterable<string>,
  separator: '-' | '_',
): string {
  const taken = new Set(existing)
  if (!taken.has(base)) return base
  for (let idx = 2; idx <= 9999; idx += 1) {
    const candidate = `${base}${separator}${idx}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}${separator}${Date.now()}`
}

export function isValidEnvSlug(slug: string): boolean {
  if (typeof slug !== 'string') return false
  if (slug.length === 0 || slug.length > 64) return false
  return ENV_SLUG_RE.test(slug)
}

export function sanitizeEnvSlug(raw: string): string {
  const lowered = raw.trim().toLowerCase()
  if (!lowered) return ''
  const replaced = lowered
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+/, '')
    .replace(/[-_]+$/, '')
  return replaced.slice(0, 64)
}

export function isValidEntityKey(key: string): boolean {
  if (typeof key !== 'string') return false
  if (key.length === 0 || key.length > 128) return false
  if (key.includes('..') || CONTROL_CHAR_RE.test(key)) return false
  return ENTITY_KEY_RE.test(key)
}

export function defaultPortForDbType(dbType: DataSourceType): number | null {
  switch (dbType) {
    case 'mysql':
      return 3306
    case 'postgres':
      return 5432
    case 'sqlite':
      return null
    case 'redis':
      return 6379
  }
}

export function createDefaultEnvironment(
  scope: EnvironmentScope,
  existingSlugs: Iterable<string> = [],
): EnvironmentSpec {
  const baseSlug = scope === 'local' ? 'local-env' : 'server-env'
  const slug = pickUniqueIdentifier(baseSlug, existingSlugs, '-')
  const suffix = slug === baseSlug ? '' : ` ${slug.slice(baseSlug.length + 1)}`
  return {
    slug,
    name: `${scope === 'local' ? 'Local' : 'Server'} Environment${suffix}`,
    scope,
    is_default: false,
    variables: [],
  }
}

export function createDefaultEnvVariable(isSecret = false): EnvVariableSpec {
  return {
    key: 'NEW_VAR',
    default_value: isSecret ? null : '',
    is_secret: isSecret,
    description: '',
  }
}

export function envSecretScope(slug: string): string {
  return `env/${slug}`
}

export function bankVarSecretScope(): string {
  return 'bank'
}

export function defaultDatasourceSecretRef(dsKey: string): string {
  const cleanKey = dsKey.trim() || 'default'
  return `keychain://simmock/bank/${cleanKey}/password`
}

export function defaultSyncTokenSecretRef(projectCode?: string | null): string {
  const cleanCode = projectCode?.trim() || 'default'
  return `keychain://simmock/server-sync/${cleanCode}`
}

function validateSegments(segments: string[]): boolean {
  return segments.every((seg) => {
    const trimmed = seg.trim()
    return trimmed.length > 0 && seg !== '.' && seg !== '..'
  })
}

export interface SecretRefTarget {
  scope: string
  key: string
}

function pushUniqueSecretCandidate(
  candidates: SecretRefTarget[],
  scope: string,
  key: string,
): void {
  if (!scope.trim() || !key.trim()) return
  if (!candidates.some((item) => item.scope === scope && item.key === key)) {
    candidates.push({ scope, key })
  }
}

export function parseSecretRefCandidates(secretRef: string): SecretRefTarget[] {
  if (typeof secretRef !== 'string') return []
  const trimmed = secretRef.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    return []
  }

  const candidates: SecretRefTarget[] = []

  if (trimmed.startsWith('keychain://')) {
    const prefix = 'keychain://simmock/'
    if (!trimmed.startsWith(prefix)) {
      return []
    }
    const rest = trimmed.slice(prefix.length)
    if (!rest) return []
    const parts = rest.split('/')
    if (parts.length < 2 || !validateSegments(parts)) {
      return []
    }
    const key = parts[parts.length - 1]
    const scope = parts.slice(0, -1).join('/')
    pushUniqueSecretCandidate(candidates, scope, key)
    pushUniqueSecretCandidate(candidates, 'refs', trimmed)
    return candidates
  }

  if (trimmed.startsWith('env://')) {
    const rest = trimmed.slice('env://'.length)
    if (!rest) return []
    const parts = rest.split('/')
    if (parts.length < 3 || !validateSegments(parts)) {
      return []
    }
    const key = parts[parts.length - 1]
    const env = parts[parts.length - 2]
    const project = parts.slice(0, -2).join('/')
    pushUniqueSecretCandidate(candidates, `env:${project}:${env}`, key)
    pushUniqueSecretCandidate(candidates, `simmock:${project}:${env}`, key)
    pushUniqueSecretCandidate(candidates, `${project}/${env}`, key)
    pushUniqueSecretCandidate(candidates, 'refs', trimmed)
    return candidates
  }

  if (trimmed.includes('://')) {
    return []
  }

  if (trimmed.includes('/')) {
    const parts = trimmed.split('/')
    if (parts.length < 2 || !validateSegments(parts)) {
      return []
    }
    const key = parts[parts.length - 1]
    const scope = parts.slice(0, -1).join('/')
    pushUniqueSecretCandidate(candidates, scope, key)
    pushUniqueSecretCandidate(candidates, 'refs', trimmed)
    return candidates
  }

  if (trimmed.includes(':')) {
    const parts = trimmed.split(':')
    if (parts.length < 2 || !validateSegments(parts)) {
      return []
    }
    const key = parts[parts.length - 1]
    const scope = parts.slice(0, -1).join(':')
    pushUniqueSecretCandidate(candidates, scope, key)
    pushUniqueSecretCandidate(candidates, 'refs', trimmed)
    return candidates
  }

  if (trimmed === '.' || trimmed === '..') {
    return []
  }
  pushUniqueSecretCandidate(candidates, 'refs', trimmed)
  return candidates
}

export function parseSecretRefTarget(secretRef: string): SecretRefTarget | null {
  return parseSecretRefCandidates(secretRef)[0] ?? null
}

export function createDefaultDataSource(
  dbType: DataSourceType,
  scope: EnvironmentScope,
  existingKeys: Iterable<string> = [],
): DataSourceSpec {
  const baseKey = `${scope}_${dbType}`
  const key = pickUniqueIdentifier(baseKey, existingKeys, '_')
  const suffix = key === baseKey ? '' : ` ${key.slice(baseKey.length + 1)}`
  const labelMap: Record<DataSourceType, string> = {
    mysql: 'MySQL',
    postgres: 'PostgreSQL',
    sqlite: 'SQLite',
    redis: 'Redis',
  }
  return {
    key,
    name: `${scope === 'local' ? 'Local' : 'Server'} ${labelMap[dbType]}${suffix}`,
    scope,
    managed_by_server: false,
    db_type: dbType,
    host: dbType === 'sqlite' ? '' : '127.0.0.1',
    port: defaultPortForDbType(dbType),
    database_name: dbType === 'sqlite' ? 'datasets/local.sqlite' : dbType === 'redis' ? '0' : 'simmock',
    username: dbType === 'sqlite' || dbType === 'redis' ? '' : 'root',
    secret_ref: dbType === 'sqlite' ? null : defaultDatasourceSecretRef(key),
    is_enabled: true,
  }
}

export function createDefaultBankVariable(
  existingKeys: Iterable<string> = [],
): BankVariableSpec {
  const key = pickUniqueIdentifier('bank_var', existingKeys, '_')
  return {
    key,
    name: key,
    scope: 'global',
    api_key: null,
    value: '',
    is_secret: false,
    source: 'manual',
  }
}

export function createDefaultBankOperation(
  opType: BankOperationType,
  datasourceKey: string,
  existingKeys: Iterable<string> = [],
): BankOperationSpec {
  const baseKey = opType === 'db_query' ? 'new_query' : 'new_redis_cmd'
  const key = pickUniqueIdentifier(baseKey, existingKeys, '_')
  const suffix = key === baseKey ? '' : ` ${key.slice(baseKey.length + 1)}`
  return {
    key,
    name: `${opType === 'db_query' ? 'SQL Query' : 'Redis Command'}${suffix}`,
    op_type: opType,
    datasource_key: datasourceKey,
    sql_text: opType === 'db_query' ? 'SELECT 1 AS ok' : null,
    redis_command: opType === 'redis_cmd' ? 'GET' : null,
    redis_args: opType === 'redis_cmd' ? ['sample:key'] : null,
    timeout_ms: 3000,
    max_rows: opType === 'db_query' ? 100 : null,
    is_write: false,
    capture_rules: [],
  }
}

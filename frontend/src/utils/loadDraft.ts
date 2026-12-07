import type {
  DatasetBindingSpec,
  DatasetSharingMode,
  ExampleStub,
  LoadPlanSpec,
  LoadProfileMode,
  LoadProfileSpec,
  LoadStageSpec,
  ProtocolKind,
  SlaOperator,
  SlaRuleSpec,
} from '../types/contracts.ts'
import type {
  MockMatchSource,
  MockTrafficEvent,
  RequestLogRecord,
} from '../types/host.ts'
import { cloneValue } from './apiDraft.ts'
import { isValidEntityKey } from './envBankDraft.ts'
import { isHostErrorCode } from './hostError.ts'

export const SLA_METRICS = [
  'p50_ms',
  'p90_ms',
  'p95_ms',
  'p99_ms',
  'p999_ms',
  'avg_latency_ms',
  'max_latency_ms',
  'min_latency_ms',
  'error_rate',
  'avg_rps',
  'peak_rps',
  'failed_requests',
  'total_requests',
] as const

export type SlaMetricName = (typeof SLA_METRICS)[number]

export const SLA_OPERATORS: readonly SlaOperator[] = ['lt', 'lte', 'gt', 'gte', 'eq'] as const

export const LOAD_PROFILE_MODES: readonly LoadProfileMode[] = [
  'fixed_vu',
  'constant_rps',
  'ramping',
  'spike',
] as const

export const DATASET_SHARING_MODES: readonly DatasetSharingMode[] = [
  'sequential',
  'random',
  'unique_once',
] as const

export interface LoadPlanValidationIssue {
  field: string
  code: string
  message_zh: string
  message_en: string
}

export interface LoadProfileCurvePoint {
  second: number
  value: number
}

export interface LoadProfileCurve {
  points: LoadProfileCurvePoint[]
  totalSeconds: number
  maxValue: number
  yAxisUnit: 'VU' | 'RPS'
  mixedAxes?: boolean
}

export type TrafficRecordItem = MockTrafficEvent | RequestLogRecord

export type TrafficStatusGroup = 'all' | '2xx' | '3xx' | '4xx' | '5xx'

export interface TrafficFilterSpec {
  protocol?: ProtocolKind | 'all' | ''
  matchSource?: MockMatchSource | 'all' | ''
  statusGroup?: TrafficStatusGroup
  search?: string
}

export function buildUniqueId(base: string, existingIds: Iterable<string>): string {
  const taken = new Set(existingIds)
  if (!taken.has(base)) return base
  for (let idx = 2; idx <= 9999; idx += 1) {
    const candidate = `${base}-${idx}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}-${Date.now()}`
}

export function createDefaultLoadStage(overrides?: Partial<LoadStageSpec>): LoadStageSpec {
  return {
    duration_sec: 10,
    target_vus: 10,
    target_rps: null,
    ...overrides,
  }
}

export function createDefaultSlaRule(overrides?: Partial<SlaRuleSpec>): SlaRuleSpec {
  return {
    metric: 'p99_ms',
    operator: 'lte',
    threshold: 200,
    abort_on_breach: false,
    ...overrides,
  }
}

export function createDefaultDatasetBinding(
  assetKey = '',
  existingNames: Iterable<string> = [],
): DatasetBindingSpec {
  const trimmedKey = assetKey.trim()
  const rawBase = trimmedKey
    ? trimmedKey.replace(/\.csv$/i, '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
    : 'dataset'
  const baseName = rawBase || 'dataset'
  const name = buildUniqueId(baseName, existingNames).replace(/-/g, '_')
  return {
    name,
    asset_key: trimmedKey,
    sharing_mode: 'sequential',
    has_header: true,
  }
}

export function createDefaultLoadPlan(
  existingIds: Iterable<string> = [],
  defaultScenarioId = '',
  defaultEnvSlug = 'local-mock',
): LoadPlanSpec {
  const id = buildUniqueId('load-plan', existingIds)
  const suffix = id === 'load-plan' ? '' : ` ${id.slice('load-plan-'.length)}`
  return {
    id,
    name: `New Load Plan${suffix}`,
    scenario_id: defaultScenarioId,
    target_env_slug: defaultEnvSlug,
    profile: {
      mode: 'fixed_vu',
      max_vus: 10,
      target_rps: null,
      duration_sec: 30,
      stages: [],
    },
    datasets: [],
    sla_rules: [createDefaultSlaRule()],
    push_report_to_server: false,
  }
}

export function duplicateLoadPlanSpec(
  source: LoadPlanSpec,
  existingIds: Iterable<string> = [],
): LoadPlanSpec {
  const copy = cloneValue(source)
  const id = buildUniqueId(`${source.id}-copy`, existingIds)
  copy.id = id
  copy.name = source.name.trim() ? `${source.name.trim()} (Copy)` : `${id} (Copy)`
  return copy
}

export function validateLoadPlan(
  plan: LoadPlanSpec,
  scenarioIds: Iterable<string>,
  envSlugs: Iterable<string>,
  csvAssetKeys: Iterable<string>,
): LoadPlanValidationIssue[] {
  const issues: LoadPlanValidationIssue[] = []
  const scenarioSet = new Set(scenarioIds)
  const envSet = new Set(envSlugs)
  const assetSet = new Set(csvAssetKeys)

  const planId = plan.id.trim()
  if (!planId || !isValidEntityKey(planId)) {
    issues.push({
      field: 'id',
      code: 'load.invalid_plan_id',
      message_zh: '压测方案 ID 须以字母或数字开头，仅允许 [A-Za-z0-9._-] 且不含 ..',
      message_en: 'Load plan ID must start with ASCII alphanumeric and contain only [A-Za-z0-9._-] without ..',
    })
  }

  const scenarioId = plan.scenario_id.trim()
  if (!scenarioId || !scenarioSet.has(scenarioId)) {
    issues.push({
      field: 'scenario_id',
      code: 'load.invalid_scenario',
      message_zh: '请选择有效的关联场景',
      message_en: 'Please select an existing target scenario',
    })
  }

  const envSlug = plan.target_env_slug.trim()
  if (!envSlug || !envSet.has(envSlug)) {
    issues.push({
      field: 'target_env_slug',
      code: 'load.invalid_env',
      message_zh: '请选择有效的目标环境',
      message_en: 'Please select an existing target environment',
    })
  }

  const { profile } = plan
  if (!Number.isInteger(profile.max_vus) || profile.max_vus < 1) {
    issues.push({
      field: 'profile.max_vus',
      code: 'load.invalid_max_vus',
      message_zh: '最大并发 VU 必须为大于等于 1 的整数',
      message_en: 'max_vus must be an integer >= 1',
    })
  }

  if (profile.mode === 'fixed_vu' || profile.mode === 'constant_rps') {
    const dur = profile.duration_sec
    if (dur === null || dur === undefined || !Number.isInteger(dur) || dur < 1) {
      issues.push({
        field: 'profile.duration_sec',
        code: 'load.invalid_duration',
        message_zh: '持续时间 duration_sec 必须为大于等于 1 秒的整数',
        message_en: 'duration_sec must be an integer >= 1 second',
      })
    }
    if (profile.mode === 'constant_rps') {
      const rps = profile.target_rps
      if (rps === null || rps === undefined || !Number.isInteger(rps) || rps < 1) {
        issues.push({
          field: 'profile.target_rps',
          code: 'load.invalid_target_rps',
          message_zh: '恒定吞吐模式必须设置整数 target_rps >= 1',
          message_en: 'constant_rps mode requires an integer target_rps >= 1',
        })
      }
    }
  } else {
    const stages = profile.stages ?? []
    if (stages.length === 0) {
      issues.push({
        field: 'profile.stages',
        code: 'load.empty_stages',
        message_zh: 'Ramping / Spike 模式至少需要 1 个加压阶段',
        message_en: 'Ramping / Spike profile requires at least one stage',
      })
    } else {
      stages.forEach((stage, idx) => {
        if (!Number.isInteger(stage.duration_sec) || stage.duration_sec < 1) {
          issues.push({
            field: `profile.stages[${idx}].duration_sec`,
            code: 'load.invalid_stage_duration',
            message_zh: `阶段 #${idx + 1} 的持续时间必须为 >= 1 秒的整数`,
            message_en: `Stage #${idx + 1} duration_sec must be an integer >= 1 second`,
          })
        }
        const hasVus = stage.target_vus !== null && stage.target_vus !== undefined
        const hasRps = stage.target_rps !== null && stage.target_rps !== undefined
        if (!hasVus && !hasRps) {
          issues.push({
            field: `profile.stages[${idx}]`,
            code: 'load.missing_stage_target',
            message_zh: `阶段 #${idx + 1} 必须指定 target_vus 或 target_rps`,
            message_en: `Stage #${idx + 1} must specify target_vus or target_rps`,
          })
        } else {
          if (hasVus && (!Number.isInteger(stage.target_vus!) || stage.target_vus! < 0)) {
            issues.push({
              field: `profile.stages[${idx}].target_vus`,
              code: 'load.invalid_stage_vus',
              message_zh: `阶段 #${idx + 1} 的 target_vus 必须为非负整数`,
              message_en: `Stage #${idx + 1} target_vus must be a non-negative integer`,
            })
          }
          if (hasRps && (!Number.isInteger(stage.target_rps!) || stage.target_rps! < 0)) {
            issues.push({
              field: `profile.stages[${idx}].target_rps`,
              code: 'load.invalid_stage_rps',
              message_zh: `阶段 #${idx + 1} 的 target_rps 必须为非负整数`,
              message_en: `Stage #${idx + 1} target_rps must be a non-negative integer`,
            })
          }
        }
      })
    }
  }

  const slaMetricSet = new Set<string>([...SLA_METRICS, 'p99_9_ms'])
  const slaOperatorSet = new Set<string>(SLA_OPERATORS)
  plan.sla_rules.forEach((rule, idx) => {
    const normalizedMetric = rule.metric.trim().toLowerCase()
    if (!slaMetricSet.has(normalizedMetric)) {
      issues.push({
        field: `sla_rules[${idx}].metric`,
        code: 'load.invalid_sla_metric',
        message_zh: `SLA 规则 #${idx + 1} 包含不支持的指标 \`${rule.metric}\``,
        message_en: `SLA rule #${idx + 1} uses unsupported metric \`${rule.metric}\``,
      })
    }
    if (!slaOperatorSet.has(rule.operator)) {
      issues.push({
        field: `sla_rules[${idx}].operator`,
        code: 'load.invalid_sla_operator',
        message_zh: `SLA 规则 #${idx + 1} 包含不支持的运算符`,
        message_en: `SLA rule #${idx + 1} uses unsupported operator`,
      })
    }
    if (typeof rule.threshold !== 'number' || !Number.isFinite(rule.threshold)) {
      issues.push({
        field: `sla_rules[${idx}].threshold`,
        code: 'load.invalid_sla_threshold',
        message_zh: `SLA 规则 #${idx + 1} 的阈值必须是有限数值`,
        message_en: `SLA rule #${idx + 1} threshold must be a finite number`,
      })
    }
  })

  plan.datasets.forEach((ds, idx) => {
    if (!ds.name.trim()) {
      issues.push({
        field: `datasets[${idx}].name`,
        code: 'load.empty_dataset_name',
        message_zh: `数据集绑定 #${idx + 1} 的变量名不能为空`,
        message_en: `Dataset binding #${idx + 1} name cannot be empty`,
      })
    }
    const key = ds.asset_key.trim()
    if (!key) {
      issues.push({
        field: `datasets[${idx}].asset_key`,
        code: 'load.empty_dataset_asset',
        message_zh: `数据集绑定 #${idx + 1} 必须关联 CSV 资源`,
        message_en: `Dataset binding #${idx + 1} must select a CSV asset`,
      })
    } else if (!assetSet.has(key)) {
      issues.push({
        field: `datasets[${idx}].asset_key`,
        code: 'load.missing_dataset_asset',
        message_zh: `数据集绑定 #${idx + 1} 引用了不存在的 CSV 资源 \`${key}\``,
        message_en: `Dataset binding #${idx + 1} references missing CSV asset \`${key}\``,
      })
    }
  })

  return issues
}

export function buildLoadProfileCurve(profile: LoadProfileSpec): LoadProfileCurve {
  const safeMaxVus =
    Number.isFinite(profile.max_vus) && profile.max_vus > 0 ? Math.trunc(profile.max_vus) : 1

  if (profile.mode === 'fixed_vu') {
    const dur =
      profile.duration_sec !== null &&
      profile.duration_sec !== undefined &&
      Number.isFinite(profile.duration_sec) &&
      profile.duration_sec >= 1
        ? Math.trunc(profile.duration_sec)
        : 1
    return {
      points: [
        { second: 0, value: safeMaxVus },
        { second: dur, value: safeMaxVus },
      ],
      totalSeconds: dur,
      maxValue: Math.max(1, safeMaxVus),
      yAxisUnit: 'VU',
    }
  }

  if (profile.mode === 'constant_rps') {
    const dur =
      profile.duration_sec !== null &&
      profile.duration_sec !== undefined &&
      Number.isFinite(profile.duration_sec) &&
      profile.duration_sec >= 1
        ? Math.trunc(profile.duration_sec)
        : 1
    const rps =
      profile.target_rps !== null &&
      profile.target_rps !== undefined &&
      Number.isFinite(profile.target_rps) &&
      profile.target_rps >= 1
        ? Math.trunc(profile.target_rps)
        : 10
    return {
      points: [
        { second: 0, value: rps },
        { second: dur, value: rps },
      ],
      totalSeconds: dur,
      maxValue: Math.max(1, rps),
      yAxisUnit: 'RPS',
    }
  }

  const stages = profile.stages ?? []
  const usesRps = stages.some((stage) => stage.target_rps !== null && stage.target_rps !== undefined)
  const usesVus = stages.some((stage) => stage.target_vus !== null && stage.target_vus !== undefined)
  const mixedAxes = usesRps && usesVus
  const yAxisUnit: 'VU' | 'RPS' = usesRps ? 'RPS' : 'VU'

  if (stages.length === 0) {
    return {
      points: [
        { second: 0, value: 0 },
        { second: 1, value: 0 },
      ],
      totalSeconds: 1,
      maxValue: 1,
      yAxisUnit,
      mixedAxes: false,
    }
  }

  const resolveTarget = (stage: LoadStageSpec): number => {
    if (usesRps) {
      const rps = stage.target_rps
      if (rps !== null && rps !== undefined && Number.isFinite(rps) && rps >= 0) {
        return Math.round(rps)
      }
      const fallback = stage.target_vus
      if (fallback !== null && fallback !== undefined && Number.isFinite(fallback) && fallback >= 0) {
        return Math.round(fallback)
      }
      return 0
    }
    const vus = stage.target_vus
    const raw =
      vus !== null && vus !== undefined && Number.isFinite(vus) && vus >= 0
        ? Math.round(vus)
        : safeMaxVus
    return Math.min(raw, safeMaxVus)
  }

  const points: LoadProfileCurvePoint[] = []
  let elapsed = 0

  if (profile.mode === 'ramping') {
    points.push({ second: 0, value: 0 })
    for (const stage of stages) {
      const dur =
        Number.isFinite(stage.duration_sec) && stage.duration_sec >= 1
          ? Math.trunc(stage.duration_sec)
          : 1
      elapsed += dur
      points.push({ second: elapsed, value: resolveTarget(stage) })
    }
  } else {
    for (const stage of stages) {
      const dur =
        Number.isFinite(stage.duration_sec) && stage.duration_sec >= 1
          ? Math.trunc(stage.duration_sec)
          : 1
      const target = resolveTarget(stage)
      points.push({ second: elapsed, value: target })
      elapsed += dur
      points.push({ second: elapsed, value: target })
    }
  }

  const totalSeconds = Math.max(1, elapsed)
  const maxValue = Math.max(1, ...points.map((pt) => pt.value))

  return {
    points,
    totalSeconds,
    maxValue,
    yAxisUnit,
    mixedAxes,
  }
}

export function isLoadConfirmRequiredError(err: unknown): boolean {
  return isHostErrorCode(err, 'desktop.load_confirm_required')
}

export function formatLoadDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0s'
  const total = Math.round(sec)
  const hours = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hours > 0) {
    return secs > 0 ? `${hours}h ${mins}m ${secs}s` : `${hours}h ${mins}m`
  }
  if (mins > 0) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
  }
  return `${secs}s`
}

export function formatErrorRatePct(rate: number): string {
  if (!Number.isFinite(rate) || rate < 0) return '0.00%'
  return `${(rate * 100).toFixed(2)}%`
}

export function filterTrafficItems<T extends TrafficRecordItem>(
  items: readonly T[],
  filter: TrafficFilterSpec,
): T[] {
  const protocol = filter.protocol?.trim().toLowerCase() || ''
  const matchSource = filter.matchSource?.trim().toLowerCase() || ''
  const statusGroup = filter.statusGroup ?? 'all'
  const needle = filter.search?.trim().toLowerCase() || ''

  return items.filter((item) => {
    if (protocol && protocol !== 'all' && item.protocol.toLowerCase() !== protocol) {
      return false
    }
    if (matchSource && matchSource !== 'all' && item.match_source.toLowerCase() !== matchSource) {
      return false
    }
    if (statusGroup !== 'all') {
      const code = item.status_code
      if (statusGroup === '2xx' && (code < 200 || code >= 300)) return false
      if (statusGroup === '3xx' && (code < 300 || code >= 400)) return false
      if (statusGroup === '4xx' && (code < 400 || code >= 500)) return false
      if (statusGroup === '5xx' && (code < 500 || code >= 600)) return false
    }
    if (needle) {
      const haystack = [
        item.method,
        item.path,
        String(item.status_code),
        item.protocol,
        item.match_source,
        item.matched_api_key ?? '',
        item.matched_example_name ?? '',
        item.request_preview,
        item.response_preview,
      ]
        .join('\n')
        .toLowerCase()
      if (!haystack.includes(needle)) {
        return false
      }
    }
    return true
  })
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function buildTrafficCurl(entry: TrafficRecordItem, hostBaseUrl?: string): string {
  const method = (entry.method || 'GET')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '') || 'GET'

  const rawPath = entry.path.trim() || '/'
  let fullUrl: string
  if (/^https?:\/\//i.test(rawPath)) {
    fullUrl = rawPath
  } else {
    const cleanBase =
      hostBaseUrl?.trim().replace(/\/+$/, '') ||
      `http://127.0.0.1:${entry.port > 0 ? entry.port : 9000}`
    const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
    fullUrl = `${cleanBase}${normalizedPath}`
  }

  const parts: string[] = ['curl', '-X', method, shellSingleQuote(fullUrl)]

  const headerEntries = Object.entries(entry.request_headers ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )
  for (const [rawKey, rawVal] of headerEntries) {
    const cleanKey = rawKey.replace(/[\r\n:]/g, '').trim()
    if (!cleanKey || cleanKey.toLowerCase() === 'content-length') continue
    const cleanVal = String(rawVal ?? '').replace(/[\r\n]/g, ' ')
    parts.push('-H', shellSingleQuote(`${cleanKey}: ${cleanVal}`))
  }

  if (entry.request_preview && entry.request_preview.length > 0) {
    parts.push('--data-raw', shellSingleQuote(entry.request_preview))
  }

  return parts.join(' ')
}

const HOP_BY_HOP_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'connection',
  'date',
  'server',
])

function isLikelyJsonText(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return false
  }
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return false
  }
}

export function buildStubFromTraffic(
  entry: TrafficRecordItem,
  stubName: string,
  overrideResponseBody?: string,
): ExampleStub {
  const responseBody =
    overrideResponseBody !== undefined ? overrideResponseBody : entry.response_preview ?? ''
  const responseHeaders: Record<string, string> = {}
  for (const [key, val] of Object.entries(entry.response_headers ?? {})) {
    const cleanKey = key.trim()
    if (!cleanKey || HOP_BY_HOP_HEADERS.has(cleanKey.toLowerCase())) continue
    responseHeaders[cleanKey] = val
  }

  const contentType = Object.entries(responseHeaders).find(
    ([k]) => k.toLowerCase() === 'content-type',
  )?.[1]
  const trimmedBody = responseBody.trim()
  const isJson =
    isLikelyJsonText(responseBody) ||
    (Boolean(contentType && contentType.toLowerCase().includes('json')) &&
      (trimmedBody.length === 0 || trimmedBody.includes('${')))

  const statusCode =
    Number.isFinite(entry.status_code) && entry.status_code >= 100 && entry.status_code <= 599
      ? Math.trunc(entry.status_code)
      : 200

  return {
    name: stubName.trim() || `Recorded ${statusCode}`,
    match_headers: {},
    match_query: {},
    match_body: {},
    match_mode: 'all',
    match_path_params: {},
    pre_steps: [],
    status_code: statusCode,
    response_headers: responseHeaders,
    response_body: responseBody,
    response_format: isJson ? 'json' : 'text',
    response_delay: 0,
    delay_strategy: 'fixed',
    delay_min: 0,
    delay_max: 0,
    asset_delivery: 'inline',
    is_recorded: true,
    sort_order: 100,
    is_default: false,
    sse_events: null,
    ws_rules: null,
  }
}

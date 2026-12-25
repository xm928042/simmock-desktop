import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import {
  HOST_IPC_COMMANDS,
  HostClient,
  createBrowserDemoTransport,
  type HostChannelHandle,
  type HostTransport,
} from '../src/services/hostClient.ts'
import { MAX_LIVE_TICKS, useLoadStore } from '../src/stores/load.ts'
import { useTrafficStore } from '../src/stores/traffic.ts'
import { MAX_LIVE_TRAFFIC, useWorkbenchStore } from '../src/stores/workbench.ts'
import { useWorkspaceStore } from '../src/stores/workspace.ts'
import {
  LOAD_REPORT_FORMAT,
  PROJECT_FORMAT,
  type LoadPlanSpec,
  type LoadReportEnvelope,
  type SimMockProjectEnvelope,
} from '../src/types/contracts.ts'
import type {
  LoadReportComparison,
  LoadStartReceipt,
  LoadStartRequest,
  LoadStreamEvent,
  MetricsTick,
  MockTrafficEvent,
  RequestLogRecord,
  WorkspaceTrafficNotification,
} from '../src/types/host.ts'
import {
  DATASET_SHARING_MODES,
  LOAD_PROFILE_MODES,
  SLA_METRICS,
  SLA_OPERATORS,
  buildLoadProfileCurve,
  buildStubFromTraffic,
  buildTrafficCurl,
  createDefaultDatasetBinding,
  createDefaultLoadPlan,
  createDefaultLoadStage,
  createDefaultSlaRule,
  duplicateLoadPlanSpec,
  filterTrafficItems,
  formatErrorRatePct,
  formatLoadDuration,
  isLoadConfirmRequiredError,
  validateLoadPlan,
} from '../src/utils/loadDraft.ts'

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function makeTrafficEvent(overrides: Partial<MockTrafficEvent> = {}): MockTrafficEvent {
  return {
    id: 'ev-1',
    port: 9000,
    protocol: 'http',
    method: 'POST',
    path: '/api/orders?dry=1',
    status_code: 201,
    latency_ms: 12,
    match_source: 'stub',
    matched_api_key: 'http:POST:/api/orders',
    matched_example_name: 'Default',
    request_headers: {
      'content-type': 'application/json',
      'content-length': '24',
      'x-trace': "o'connor",
    },
    response_headers: {
      'content-type': 'application/json',
      'Content-Encoding': 'gzip',
      'content-length': '19',
      connection: 'keep-alive',
    },
    request_preview: '{"user":"o\'reilly"}',
    response_preview: '{"orderId":"ord-1"}',
    timestamp_utc: '2026-12-07T00:00:00Z',
    ...overrides,
  }
}

function makePersistedLog(overrides: Partial<RequestLogRecord> = {}): RequestLogRecord {
  return {
    id: 'log-1',
    workspace_id: 'ws-1',
    port: 9000,
    protocol: 'graphql',
    method: 'POST',
    path: '/graphql',
    status_code: 502,
    latency_ms: 48,
    match_source: 'proxy',
    matched_api_key: null,
    matched_example_name: null,
    request_headers: { 'content-type': 'application/json' },
    response_headers: { 'content-type': 'text/plain' },
    request_preview: '{"query":"{ orders }"}',
    response_preview: 'bad gateway',
    timestamp_utc: '2026-12-07T00:01:00Z',
    ...overrides,
  }
}

function makeTick(elapsedMs: number, overrides: Partial<MetricsTick> = {}): MetricsTick {
  return {
    slice_id: 'slice-1',
    elapsed_ms: elapsedMs,
    active_vus: 10,
    requests_total: Math.round(elapsedMs / 10),
    requests_failed: 0,
    rps: 100,
    p50_ms: 4,
    p90_ms: 8,
    p95_ms: 10,
    p99_ms: 15,
    bytes_sent: 1024,
    bytes_received: 2048,
    ...overrides,
  }
}

function makeSampleReport(reportId: string, planId = 'order-baseline'): LoadReportEnvelope {
  return {
    format: LOAD_REPORT_FORMAT,
    report_id: reportId,
    project_code: 'demo',
    plan_id: planId,
    scenario_id: 'order-smoke',
    source: 'desktop',
    started_at: '2026-12-07T00:00:00Z',
    ended_at: '2026-12-07T00:00:10Z',
    summary: {
      total_requests: 1000,
      success_requests: 995,
      failed_requests: 5,
      avg_rps: 100,
      peak_rps: 135,
      latency_ms: {
        min: 1,
        avg: 6,
        p50: 5,
        p90: 11,
        p95: 14,
        p99: 22,
        p999: 35,
        max: 42,
      },
      error_breakdown: { timeout: 5 },
    },
    sla_passed: true,
    sla_results: [
      { metric: 'p99_ms', operator: 'lte', threshold: 200, actual: 22, passed: true },
    ],
    timeseries_1s: [{ second: 1, rps: 100, active_vus: 10, errors: 0, p99_ms: 22 }],
    hdr_histogram_b64: null,
  }
}

test('loadDraft exports exact 13 Rust SLA metrics, operators, modes, factories, and formatters', () => {
  assert.deepEqual(SLA_METRICS, [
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
  ])
  assert.deepEqual(SLA_OPERATORS, ['lt', 'lte', 'gt', 'gte', 'eq'])
  assert.deepEqual(LOAD_PROFILE_MODES, ['fixed_vu', 'constant_rps', 'ramping', 'spike'])
  assert.deepEqual(DATASET_SHARING_MODES, ['sequential', 'random', 'unique_once'])

  const plan = createDefaultLoadPlan(['load-plan'], 'order-smoke', 'local-mock')
  assert.equal(plan.id, 'load-plan-2')
  assert.equal(plan.scenario_id, 'order-smoke')
  assert.equal(plan.target_env_slug, 'local-mock')
  assert.equal(plan.sla_rules.length, 1)

  const dup = duplicateLoadPlanSpec(plan, ['load-plan', 'load-plan-2'])
  assert.equal(dup.id, 'load-plan-2-copy')
  assert.equal(dup.name, 'New Load Plan 2 (Copy)')

  const stage = createDefaultLoadStage()
  assert.equal(stage.duration_sec, 10)
  assert.equal(stage.target_vus, 10)

  const rule = createDefaultSlaRule()
  assert.equal(rule.metric, 'p99_ms')
  assert.equal(rule.operator, 'lte')

  const ds = createDefaultDatasetBinding('users.csv')
  assert.equal(ds.name, 'users')
  assert.equal(ds.asset_key, 'users.csv')
  assert.equal(ds.sharing_mode, 'sequential')
  assert.equal(ds.has_header, true)

  assert.equal(formatLoadDuration(0), '0s')
  assert.equal(formatLoadDuration(45), '45s')
  assert.equal(formatLoadDuration(90), '1m 30s')
  assert.equal(formatLoadDuration(3665), '1h 1m 5s')
  assert.equal(formatErrorRatePct(0.0125), '1.25%')
  assert.equal(formatErrorRatePct(Number.NaN), '0.00%')

  assert.equal(
    isLoadConfirmRequiredError({
      code: 'desktop.load_confirm_required',
      message_zh: '需要确认',
      message_en: 'Confirm required',
    }),
    true,
  )
  assert.equal(isLoadConfirmRequiredError({ code: 'desktop.invalid_input' }), false)
})

test('buildLoadProfileCurve computes exact curve coordinates for all 4 load profile modes', () => {
  const fixedCurve = buildLoadProfileCurve({
    mode: 'fixed_vu',
    max_vus: 25,
    target_rps: null,
    duration_sec: 30,
    stages: [],
  })
  assert.equal(fixedCurve.yAxisUnit, 'VU')
  assert.equal(fixedCurve.totalSeconds, 30)
  assert.equal(fixedCurve.maxValue, 25)
  assert.deepEqual(fixedCurve.points, [
    { second: 0, value: 25 },
    { second: 30, value: 25 },
  ])

  const rpsCurve = buildLoadProfileCurve({
    mode: 'constant_rps',
    max_vus: 50,
    target_rps: 200,
    duration_sec: 15,
    stages: [],
  })
  assert.equal(rpsCurve.yAxisUnit, 'RPS')
  assert.equal(rpsCurve.totalSeconds, 15)
  assert.equal(rpsCurve.maxValue, 200)
  assert.deepEqual(rpsCurve.points, [
    { second: 0, value: 200 },
    { second: 15, value: 200 },
  ])

  const rampingVuCurve = buildLoadProfileCurve({
    mode: 'ramping',
    max_vus: 40,
    target_rps: null,
    duration_sec: null,
    stages: [
      { duration_sec: 10, target_vus: 20, target_rps: null },
      { duration_sec: 20, target_vus: 60, target_rps: null }, // clamped to max_vus 40
    ],
  })
  assert.equal(rampingVuCurve.yAxisUnit, 'VU')
  assert.equal(rampingVuCurve.totalSeconds, 30)
  assert.equal(rampingVuCurve.maxValue, 40)
  assert.deepEqual(rampingVuCurve.points, [
    { second: 0, value: 0 },
    { second: 10, value: 20 },
    { second: 30, value: 40 },
  ])

  const spikeRpsCurve = buildLoadProfileCurve({
    mode: 'spike',
    max_vus: 100,
    target_rps: null,
    duration_sec: null,
    stages: [
      { duration_sec: 5, target_vus: null, target_rps: 50 },
      { duration_sec: 5, target_vus: null, target_rps: 500 },
      { duration_sec: 5, target_vus: null, target_rps: 50 },
    ],
  })
  assert.equal(spikeRpsCurve.yAxisUnit, 'RPS')
  assert.equal(spikeRpsCurve.totalSeconds, 15)
  assert.equal(spikeRpsCurve.maxValue, 500)
  assert.deepEqual(spikeRpsCurve.points, [
    { second: 0, value: 50 },
    { second: 5, value: 50 },
    { second: 5, value: 500 },
    { second: 10, value: 500 },
    { second: 10, value: 50 },
    { second: 15, value: 50 },
  ])

  const emptyStageCurve = buildLoadProfileCurve({
    mode: 'ramping',
    max_vus: 10,
    target_rps: null,
    duration_sec: null,
    stages: [],
  })
  assert.ok(emptyStageCurve.totalSeconds >= 1)
  assert.ok(emptyStageCurve.maxValue >= 1)
})

test('validateLoadPlan catches invalid plan fields, profile rules, all 13 SLA metrics, and datasets', () => {
  const validPlan: LoadPlanSpec = {
    id: 'order-stress',
    name: 'Order Stress',
    scenario_id: 'order-smoke',
    target_env_slug: 'local-mock',
    profile: {
      mode: 'constant_rps',
      max_vus: 20,
      target_rps: 100,
      duration_sec: 10,
      stages: [],
    },
    datasets: [
      { name: 'users', asset_key: 'users_csv', sharing_mode: 'sequential', has_header: true },
    ],
    sla_rules: SLA_METRICS.map((metric) => ({
      metric,
      operator: 'lte',
      threshold: 100,
      abort_on_breach: false,
    })),
    push_report_to_server: false,
  }

  assert.deepEqual(
    validateLoadPlan(validPlan, ['order-smoke'], ['local-mock'], ['users_csv']),
    [],
  )

  // p99_9_ms alias accepted (matches Rust load_engine.rs)
  const aliasPlan = cloneJson(validPlan)
  aliasPlan.sla_rules = [
    { metric: 'p99_9_ms', operator: 'lte', threshold: 250, abort_on_breach: false },
  ]
  assert.deepEqual(
    validateLoadPlan(aliasPlan, ['order-smoke'], ['local-mock'], ['users_csv']),
    [],
  )

  // Fractional integers caught cleanly
  const fractionalPlan = cloneJson(validPlan)
  fractionalPlan.profile.max_vus = 2.5
  fractionalPlan.profile.duration_sec = 10.5
  fractionalPlan.profile.target_rps = 99.9
  const fractionalCodes = new Set(
    validateLoadPlan(fractionalPlan, ['order-smoke'], ['local-mock'], ['users_csv']).map(
      (i) => i.code,
    ),
  )
  assert.ok(fractionalCodes.has('load.invalid_max_vus'))
  assert.ok(fractionalCodes.has('load.invalid_duration'))
  assert.ok(fractionalCodes.has('load.invalid_target_rps'))

  // Mixed stages axis flag & fallback
  const mixedCurve = buildLoadProfileCurve({
    mode: 'spike',
    max_vus: 20,
    target_rps: null,
    duration_sec: null,
    stages: [
      { duration_sec: 5, target_vus: 10, target_rps: null },
      { duration_sec: 5, target_vus: null, target_rps: 80 },
    ],
  })
  assert.equal(mixedCurve.yAxisUnit, 'RPS')
  assert.equal(mixedCurve.mixedAxes, true)
  assert.deepEqual(mixedCurve.points, [
    { second: 0, value: 10 },
    { second: 5, value: 10 },
    { second: 5, value: 80 },
    { second: 10, value: 80 },
  ])

  const brokenPlan: LoadPlanSpec = {
    id: '../bad',
    name: '',
    scenario_id: 'missing-scenario',
    target_env_slug: 'missing-env',
    profile: {
      mode: 'ramping',
      max_vus: 0,
      target_rps: null,
      duration_sec: null,
      stages: [],
    },
    datasets: [{ name: '', asset_key: 'absent_csv', sharing_mode: 'random', has_header: false }],
    sla_rules: [
      { metric: 'bogus_metric', operator: 'lte', threshold: Number.NaN, abort_on_breach: true },
    ],
    push_report_to_server: false,
  }

  const issues = validateLoadPlan(brokenPlan, ['order-smoke'], ['local-mock'], ['users_csv'])
  const codes = new Set(issues.map((item) => item.code))
  assert.ok(codes.has('load.invalid_plan_id'))
  assert.ok(codes.has('load.invalid_scenario'))
  assert.ok(codes.has('load.invalid_env'))
  assert.ok(codes.has('load.invalid_max_vus'))
  assert.ok(codes.has('load.empty_stages'))
  assert.ok(codes.has('load.invalid_sla_metric'))
  assert.ok(codes.has('load.invalid_sla_threshold'))
  assert.ok(codes.has('load.empty_dataset_name'))
  assert.ok(codes.has('load.missing_dataset_asset'))
})

test('traffic helpers filter mixed traffic records, build POSIX-escaped cURL, and construct recorded stubs', () => {
  const ev = makeTrafficEvent()
  const log = makePersistedLog()
  const missEv = makeTrafficEvent({
    id: 'ev-miss',
    method: 'GET',
    path: '/api/missing',
    status_code: 404,
    match_source: 'miss',
    matched_api_key: null,
    matched_example_name: null,
    response_headers: { 'content-type': 'text/plain' },
    request_preview: '',
    response_preview: 'Not Found',
  })

  const items = [ev, log, missEv]
  assert.equal(filterTrafficItems(items, { protocol: 'graphql' }).length, 1)
  assert.equal(filterTrafficItems(items, { matchSource: 'miss' }).length, 1)
  assert.equal(filterTrafficItems(items, { statusGroup: '2xx' }).length, 1)
  assert.equal(filterTrafficItems(items, { statusGroup: '4xx' }).length, 1)
  assert.equal(filterTrafficItems(items, { statusGroup: '5xx' }).length, 1)
  assert.equal(filterTrafficItems(items, { search: 'ord-1' }).length, 1)
  assert.equal(filterTrafficItems(items, { search: 'bad gateway' }).length, 1)

  const curl = buildTrafficCurl(ev, 'http://127.0.0.1:9100/')
  assert.ok(curl.startsWith("curl -X POST 'http://127.0.0.1:9100/api/orders?dry=1'"))
  assert.ok(!curl.includes('content-length'))
  assert.ok(curl.includes("-H 'x-trace: o'\\''connor'"))
  assert.ok(curl.includes("--data-raw '{\"user\":\"o'\\''reilly\"}'"))

  const jsonStub = buildStubFromTraffic(ev, 'Recorded Order')
  assert.equal(jsonStub.name, 'Recorded Order')
  assert.equal(jsonStub.is_recorded, true)
  assert.equal(jsonStub.is_default, false)
  assert.equal(jsonStub.status_code, 201)
  assert.equal(jsonStub.response_format, 'json')
  assert.equal(jsonStub.response_headers['content-length'], undefined)
  assert.equal(jsonStub.response_headers['Content-Encoding'], undefined)
  assert.equal(jsonStub.response_headers['content-encoding'], undefined)
  assert.equal(jsonStub.response_headers.connection, undefined)
  assert.equal(jsonStub.response_headers['content-type'], 'application/json')

  const templatedStub = buildStubFromTraffic(
    log,
    'Fallback Text',
    '{"error":"${faker.word()}"}',
  )
  assert.equal(templatedStub.status_code, 502)
  assert.equal(templatedStub.response_format, 'json')
  assert.equal(templatedStub.response_body, '{"error":"${faker.word()}"}')

  const plainTextStub = buildStubFromTraffic(missEv, '')
  assert.equal(plainTextStub.name, 'Recorded 404')
  assert.equal(plainTextStub.response_format, 'text')
})

test('workspace store manages LoadPlan and CSV AssetManifestEntry CRUD cleanly', async () => {
  setActivePinia(createPinia())
  const workspace = useWorkspaceStore()
  workspace.setClient(new HostClient(createBrowserDemoTransport()))

  await workspace.refreshWorkspaces()
  await workspace.selectWorkspace('demo-workspace')
  assert.equal(workspace.activeLoadPlans.length, 1)
  assert.equal(workspace.activeCsvAssets.length, 1)
  assert.equal(workspace.activeCsvAssets[0].asset_key, 'users_csv')

  const plan = createDefaultLoadPlan(
    workspace.activeLoadPlans.map((p) => p.id),
    'order-smoke',
    'local-mock',
  )
  const created = workspace.upsertLoadPlan(plan)
  assert.ok(created !== null)
  assert.equal(workspace.isDirty, true)
  assert.equal(workspace.activeLoadPlans.length, 2)

  // Reject collision & invalid ID
  assert.equal(workspace.upsertLoadPlan({ ...created, id: 'order-baseline' }, created.id), null)
  assert.equal(workspace.upsertLoadPlan({ ...created, id: '../bad' }), null)

  // Rename via originalId
  const renamed = workspace.upsertLoadPlan({ ...created, id: 'renamed-plan', name: 'Renamed' }, created.id)
  assert.equal(renamed?.id, 'renamed-plan')
  assert.ok(!workspace.activeLoadPlans.some((p) => p.id === created.id))

  // Duplicate & delete
  const dup = workspace.duplicateLoadPlan('renamed-plan')
  assert.equal(dup?.id, 'renamed-plan-copy')
  assert.equal(workspace.deleteLoadPlan('renamed-plan-copy'), true)
  assert.equal(workspace.deleteLoadPlan('missing-plan'), false)

  // CSV AssetManifestEntry upsert & delete
  const upsertedAsset = workspace.upsertAssetManifestEntry({
    asset_key: 'orders_csv',
    kind: 'dataset_csv',
    relative_path: 'datasets/orders.csv',
    sha256: 'abc',
    size_bytes: 12,
    mime_type: 'text/csv',
  })
  assert.equal(upsertedAsset?.asset_key, 'orders_csv')
  assert.equal(workspace.activeCsvAssets.length, 2)
  assert.equal(workspace.deleteAssetManifestEntry('orders_csv'), true)
  assert.equal(workspace.activeCsvAssets.length, 1)
})

test('workbench store buffers live traffic while paused, tracks overflow count, and merges on resume', () => {
  setActivePinia(createPinia())
  const workbench = useWorkbenchStore()

  const makeNotif = (idx: number): WorkspaceTrafficNotification => ({
    workspace_id: 'demo-workspace',
    request_count: idx,
    event: makeTrafficEvent({ id: `ev-${idx}`, path: `/api/item/${idx}` }),
  })

  workbench.pushTrafficEvent(makeNotif(1))
  assert.equal(workbench.liveTraffic.length, 1)
  assert.equal(workbench.liveTrafficPaused, false)

  workbench.setLiveTrafficPaused(true)
  assert.equal(workbench.liveTrafficPaused, true)

  for (let i = 2; i <= MAX_LIVE_TRAFFIC + 12; i += 1) {
    workbench.pushTrafficEvent(makeNotif(i))
  }
  assert.equal(workbench.liveTraffic.length, 1)
  assert.equal(workbench.bufferedLiveTraffic.length, MAX_LIVE_TRAFFIC)
  assert.equal(workbench.pausedDroppedCount, 11)

  workbench.setLiveTrafficPaused(false)
  assert.equal(workbench.liveTrafficPaused, false)
  assert.equal(workbench.bufferedLiveTraffic.length, 0)
  assert.equal(workbench.pausedDroppedCount, 0)
  assert.equal(workbench.liveTraffic.length, MAX_LIVE_TRAFFIC)
  assert.equal(workbench.liveTraffic[0].event.id, `ev-${MAX_LIVE_TRAFFIC + 12}`)

  workbench.setLiveTrafficPaused(true)
  workbench.pushTrafficEvent(makeNotif(999))
  workbench.clearLiveTraffic()
  assert.equal(workbench.liveTraffic.length, 0)
  assert.equal(workbench.bufferedLiveTraffic.length, 0)
  assert.equal(workbench.pausedDroppedCount, 0)
})

test('load store handles streamed runs, non-loopback confirmation, reports comparison, CSV IPC, and race guards', async () => {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()

  let confirmRequiredOnce = true
  let deferredStartChannel: HostChannelHandle<LoadStreamEvent> | null = null
  let deferredReportResolve: ((val: LoadReportEnvelope) => void) | null = null
  let deferredActiveRunsResolve: ((runs: Array<{
    run_id: string
    slice_id: string
    workspace_id: string
    plan_id: string
    scenario_id: string
    started_at_utc: string
  }>) => void) | null = null
  let deferredReportsListResolve: ((rows: Array<{
    report_id: string
    workspace_id: string
    project_code: string
    plan_id: string
    scenario_id: string
    source: string
    sla_passed: boolean
    avg_rps: number
    peak_rps: number
    p99_ms: number
    error_rate: number
    started_at: string
    ended_at: string
  }>) => void) | null = null
  const savedCsvCalls: string[] = []
  const deletedReportIds: string[] = []

  const reportA = makeSampleReport('rep-baseline')
  const reportB = makeSampleReport('rep-candidate')

  const customTransport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.loadStart) {
        const req = args?.req as LoadStartRequest
        const onEvent = args?.onEvent as HostChannelHandle<LoadStreamEvent>
        if (confirmRequiredOnce && !req.confirm_non_loopback) {
          confirmRequiredOnce = false
          throw {
            code: 'desktop.load_confirm_required',
            message_zh: '目标为非环回地址且并发较高，请二次确认',
            message_en: 'Non-loopback high-concurrency load test requires explicit confirmation',
          }
        }
        deferredStartChannel = onEvent
        const receipt: LoadStartReceipt = {
          run_id: 'run-live-1',
          slice_id: 'slice-live-1',
          workspace_id: req.workspace_id,
          plan_id: req.plan_id,
          scenario_id: 'order-smoke',
          main_bank_ops_warning: ['charge_card'],
          started_at_utc: '2026-12-07T00:00:00Z',
        }
        onEvent.onmessage?.({
          type: 'started',
          run_id: receipt.run_id,
          slice_id: receipt.slice_id,
          main_bank_ops_warning: ['charge_card'],
          started_at_utc: receipt.started_at_utc,
        })
        return receipt as T
      }
      if (cmd === HOST_IPC_COMMANDS.loadStop) {
        return true as T
      }
      if (cmd === HOST_IPC_COMMANDS.loadActiveRuns) {
        return new Promise<T>((resolve) => {
          deferredActiveRunsResolve = (runs) => resolve(runs as T)
        })
      }
      if (cmd === HOST_IPC_COMMANDS.loadReportsList) {
        if (args?.planId === 'slow-refresh') {
          return new Promise<T>((resolve) => {
            deferredReportsListResolve = (rows) => resolve(rows as T)
          })
        }
        return [
          {
            report_id: reportA.report_id,
            workspace_id: 'demo-workspace',
            project_code: 'demo',
            plan_id: 'order-baseline',
            scenario_id: 'order-smoke',
            source: 'desktop',
            sla_passed: true,
            avg_rps: 100,
            peak_rps: 135,
            p99_ms: 22,
            error_rate: 0.005,
            started_at: reportA.started_at,
            ended_at: reportA.ended_at,
          },
        ] as T
      }
      if (cmd === HOST_IPC_COMMANDS.loadReportGet) {
        const reportId = String(args?.reportId ?? '')
        if (reportId === 'slow-report') {
          return new Promise<T>((resolve) => {
            deferredReportResolve = (val) => resolve(val as T)
          })
        }
        return cloneJson(reportId === reportB.report_id ? reportB : reportA) as T
      }
      if (cmd === HOST_IPC_COMMANDS.loadReportDelete) {
        deletedReportIds.push(String(args?.reportId ?? ''))
        return true as T
      }
      if (cmd === HOST_IPC_COMMANDS.loadReportsCompare) {
        const cmp: LoadReportComparison = {
          baseline_report_id: String(args?.baselineReportId ?? ''),
          candidate_report_id: String(args?.candidateReportId ?? ''),
          baseline_sla_passed: true,
          candidate_sla_passed: true,
          avg_rps: { baseline: 100, candidate: 120, delta: 20, delta_pct: 20 },
          peak_rps: { baseline: 130, candidate: 150, delta: 20, delta_pct: 15.38 },
          latency_avg_ms: { baseline: 8, candidate: 6, delta: -2, delta_pct: -25 },
          p50_ms: { baseline: 6, candidate: 5, delta: -1, delta_pct: -16.67 },
          p90_ms: { baseline: 12, candidate: 10, delta: -2, delta_pct: -16.67 },
          p95_ms: { baseline: 15, candidate: 12, delta: -3, delta_pct: -20 },
          p99_ms: { baseline: 22, candidate: 18, delta: -4, delta_pct: -18.18 },
          p999_ms: { baseline: 35, candidate: 28, delta: -7, delta_pct: -20 },
          error_rate: { baseline: 0.01, candidate: 0.002, delta: -0.008, delta_pct: -80 },
        }
        return cmp as T
      }
      if (cmd === HOST_IPC_COMMANDS.workspaceSaveCsvAsset) {
        savedCsvCalls.push(String(args?.filename ?? ''))
      }
      return demoTransport.invoke<T>(cmd, args)
    },
    createChannel: demoTransport.createChannel,
    listen: demoTransport.listen,
  }

  const client = new HostClient(customTransport)
  const workspace = useWorkspaceStore()
  const load = useLoadStore()
  workspace.setClient(client)
  load.setClient(client)

  await workspace.refreshWorkspaces()
  await workspace.selectWorkspace('demo-workspace')

  // 1. Non-loopback confirmation flow
  const firstTry = await load.startLoadRun('order-baseline', 'local-mock', false)
  assert.equal(firstTry, null)
  assert.equal(load.activeRun, null)
  assert.equal(load.pendingNonLoopbackConfirm?.planId, 'order-baseline')

  const confirmed = await load.confirmAndStartNonLoopback()
  assert.equal(confirmed?.run_id, 'run-live-1')
  assert.equal(load.pendingNonLoopbackConfirm, null)
  assert.equal(load.activeRun?.run_id, 'run-live-1')
  assert.deepEqual(load.mainBankWarnings, ['charge_card'])

  // 2. Tick cap at MAX_LIVE_TICKS (600) & duplicate/concurrent startLoadRun never kills active stream
  for (let i = 1; i <= MAX_LIVE_TICKS + 15; i += 1) {
    deferredStartChannel?.onmessage?.({
      type: 'tick',
      run_id: 'run-live-1',
      tick: makeTick(i * 1000),
    })
  }
  assert.equal(load.liveTicks.length, MAX_LIVE_TICKS)
  assert.equal(load.liveTicks[0].elapsed_ms, 16_000)

  const duplicateAttempt = await load.startLoadRun('order-baseline', 'local-mock', false)
  assert.equal(duplicateAttempt, null)
  assert.equal(load.lastError?.code, 'desktop.load_already_running')
  assert.equal(load.activeRun?.run_id, 'run-live-1')

  // Stream remains alive and keeps receiving ticks after rejected concurrent startLoadRun
  deferredStartChannel?.onmessage?.({
    type: 'tick',
    run_id: 'run-live-1',
    tick: makeTick((MAX_LIVE_TICKS + 16) * 1000),
  })
  assert.equal(load.liveTicks[load.liveTicks.length - 1].elapsed_ms, (MAX_LIVE_TICKS + 16) * 1000)

  // 3. Stale completed event with mismatched run_id must NOT clear activeRun
  deferredStartChannel?.onmessage?.({
    type: 'completed',
    run_id: 'other-stale-run',
    report: makeSampleReport('rep-stale'),
    main_bank_ops_warning: [],
  })
  assert.equal(load.activeRun?.run_id, 'run-live-1')

  // 4. Matching completed event clears activeRun and refreshes reports
  deferredStartChannel?.onmessage?.({
    type: 'completed',
    run_id: 'run-live-1',
    report: reportA,
    main_bank_ops_warning: ['charge_card'],
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(load.activeRun, null)
  assert.equal(load.lastCompletedReport?.report_id, 'rep-baseline')
  assert.equal(load.reportSummaries.length, 1)

  // 5. Report detail, compare, delete cleanup + delete invalidates in-flight detail/refresh queries without wedging flags
  await load.loadReportDetail('rep-baseline')
  assert.equal(load.selectedReport?.report_id, 'rep-baseline')
  const cmp = await load.compareReports('rep-baseline', 'rep-candidate')
  assert.equal(cmp?.avg_rps.delta, 20)
  const inflightDetail = load.loadReportDetail('slow-report')
  const inflightRefresh = load.refreshReports('slow-refresh')
  assert.equal(load.loadingReports, true)
  assert.equal(await load.deleteReport('rep-baseline'), true)
  assert.equal(load.loadingReports, false)
  deferredReportResolve?.(reportB)
  deferredReportsListResolve?.([])
  assert.equal(await inflightDetail, null)
  assert.deepEqual(await inflightRefresh, [])
  assert.equal(load.loadingReports, false)
  assert.deepEqual(deletedReportIds, ['rep-baseline'])
  assert.equal(load.selectedReport, null)
  assert.equal(load.comparison, null)

  // 6. CSV preview & save: clean workspace auto-persists manifest for immediate preview; dirty workspace preserves dirty draft
  assert.equal(workspace.isDirty, false)
  const seededPreview = await load.previewCsvAsset('users_csv', 2)
  assert.deepEqual(seededPreview?.headers, ['user_id', 'email', 'tier'])
  const savedCsv = await load.saveCsvAsset('new_csv', 'new_data.csv', 'k,v\n1,a\n')
  assert.equal(savedCsv?.asset_key, 'new_csv')
  assert.deepEqual(savedCsvCalls, ['new_data.csv'])
  assert.equal(workspace.isDirty, false)
  assert.ok(workspace.activeCsvAssets.some((a) => a.asset_key === 'new_csv'))
  const immediatePreview = await load.previewCsvAsset('new_csv', 10)
  assert.deepEqual(immediatePreview?.headers, ['k', 'v'])
  assert.deepEqual(immediatePreview?.rows, [['1', 'a']])

  // Dirty workspace: saveCsvAsset does NOT silently save unrelated dirty edits
  workspace.mutateDraftProject((p) => {
    p.project.description = 'unsaved-edit'
  })
  assert.equal(workspace.isDirty, true)
  const dirtyCsv = await load.saveCsvAsset('dirty_csv', 'dirty_data.csv', 'x,y\n10,20\n')
  assert.equal(dirtyCsv?.asset_key, 'dirty_csv')
  assert.equal(workspace.isDirty, true)
  assert.equal(workspace.draftProject?.project.description, 'unsaved-edit')

  // 7. Stale async guard across resetForWorkspace
  const slowPromise = load.loadReportDetail('slow-report')
  load.resetForWorkspace()
  deferredReportResolve?.(reportB)
  const slowResult = await slowPromise
  assert.equal(slowResult, null)
  assert.equal(load.selectedReport, null)
  assert.deepEqual(load.liveTicks, [])
  assert.deepEqual(load.csvPreviewsByKey, {})

  // 8. Stopped & failed stream events (including async Stopped report arriving AFTER stopActiveRun resolves)
  await load.startLoadRun('order-baseline', 'local-mock', true)
  assert.equal(load.activeRun?.run_id, 'run-live-1')
  const firstRunChannel = deferredStartChannel
  const stoppedOk = await load.stopActiveRun()
  assert.equal(stoppedOk, true)
  assert.equal(load.activeRun, null)
  firstRunChannel?.onmessage?.({
    type: 'stopped',
    run_id: 'run-live-1',
    report: makeSampleReport('rep-stopped-partial'),
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(load.lastCompletedReport?.report_id, 'rep-stopped-partial')
  assert.equal(load.reportSummaries.length, 1)

  // Stopping and immediately launching a new run discards the stale prior stream's late Stopped event
  await load.startLoadRun('order-baseline', 'local-mock', true)
  const stoppedChan = deferredStartChannel
  await load.stopActiveRun()
  await load.startLoadRun('order-baseline', 'local-mock', true)
  stoppedChan?.onmessage?.({
    type: 'stopped',
    run_id: 'run-live-1',
    report: makeSampleReport('rep-stale-after-restart'),
  })
  assert.equal(load.lastCompletedReport, null)
  deferredStartChannel?.onmessage?.({
    type: 'stopped',
    run_id: 'run-live-1',
    report: null,
  })
  assert.equal(load.activeRun, null)

  await load.startLoadRun('order-baseline', 'local-mock', true)
  deferredStartChannel?.onmessage?.({
    type: 'failed',
    run_id: 'run-live-1',
    error: {
      code: 'desktop.load_worker_failed',
      message_zh: '压测失败',
      message_en: 'Load worker failed',
    },
  })
  assert.equal(load.activeRun, null)
  assert.equal(load.lastError?.code, 'desktop.load_worker_failed')

  // 9. Stale syncActiveRuns response in-flight while a new run starts must NOT clobber activeRun
  const inFlightSync = load.syncActiveRuns()
  await load.startLoadRun('order-baseline', 'local-mock', true)
  assert.equal(load.activeRun?.run_id, 'run-live-1')
  deferredActiveRunsResolve?.([])
  const syncedRuns = await inFlightSync
  assert.deepEqual(syncedRuns, [])
  assert.equal(load.activeRun?.run_id, 'run-live-1')
})

test('traffic store queries/clears persisted logs, runs templatize/schemaDiff, and guards workspace resets', async () => {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()
  let logs: RequestLogRecord[] = [
    makePersistedLog({ id: 'log-a', protocol: 'http', status_code: 200, match_source: 'stub' }),
    makePersistedLog({ id: 'log-b', protocol: 'grpc', status_code: 500, match_source: 'miss' }),
  ]
  let deferredLogsResolve: ((rows: RequestLogRecord[]) => void) | null = null

  const customTransport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.mockLogsQuery) {
        const query = args?.query as { search?: string | null }
        if (query.search === 'slow-query') {
          return new Promise<T>((resolve) => {
            deferredLogsResolve = (rows) => resolve(rows as T)
          })
        }
        return cloneJson(logs) as T
      }
      if (cmd === HOST_IPC_COMMANDS.mockLogsClear) {
        const count = logs.length
        logs = []
        return count as T
      }
      return demoTransport.invoke<T>(cmd, args)
    },
    createChannel: demoTransport.createChannel,
    listen: demoTransport.listen,
  }

  const client = new HostClient(customTransport)
  const workspace = useWorkspaceStore()
  const traffic = useTrafficStore()
  workspace.setClient(client)
  traffic.setClient(client)

  await workspace.refreshWorkspaces()
  await workspace.selectWorkspace('demo-workspace')

  const fetched = await traffic.queryPersistedLogs({ limit: 100 })
  assert.equal(fetched.length, 2)
  assert.equal(traffic.persistedLogs.length, 2)

  const templatized = await traffic.templatizePayload({ email: 'alice@example.com', id: 42 })
  assert.deepEqual(templatized, { email: '${faker.email()}', id: 42 })

  const diff = await traffic.computeSchemaDiff({ id: 1, ok: true }, { id: '1' })
  assert.equal(diff?.clean, false)
  assert.equal(traffic.schemaDiffResult?.diff_count, 2)
  traffic.clearSchemaDiff()
  assert.equal(traffic.schemaDiffResult, null)

  const cleared = await traffic.clearPersistedLogs()
  assert.equal(cleared, 2)
  assert.equal(traffic.persistedLogs.length, 0)

  // clearPersistedLogs discards slower in-flight queryPersistedLogs response and never wedges loadingLogs
  const slowBeforeClear = traffic.queryPersistedLogs({ search: 'slow-query' })
  assert.equal(traffic.loadingLogs, true)
  await traffic.clearPersistedLogs()
  assert.equal(traffic.loadingLogs, false)
  deferredLogsResolve?.([makePersistedLog({ id: 'stale-after-clear' })])
  const clearedAfterResolve = await slowBeforeClear
  assert.deepEqual(clearedAfterResolve, [])
  assert.equal(traffic.loadingLogs, false)
  assert.equal(traffic.persistedLogs.length, 0)

  // Stale query discarded after resetForWorkspace()
  const slowQuery = traffic.queryPersistedLogs({ search: 'slow-query' })
  traffic.resetForWorkspace()
  deferredLogsResolve?.([makePersistedLog({ id: 'stale-log' })])
  const slowOut = await slowQuery
  assert.deepEqual(slowOut, [])
  assert.equal(traffic.persistedLogs.length, 0)

  // In-flight computeSchemaDiff discarded after clearSchemaDiff() and workspace reset
  let deferredDiffResolve: ((res: { clean: boolean; diff_count: number; diffs: [] }) => void) | null = null
  let deferredTmplResolve: ((res: Record<string, unknown>) => void) | null = null
  let lastQueryFilter: Record<string, unknown> | null = null
  const raceTransport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.matcherSchemaDiff) {
        return new Promise<T>((resolve) => {
          deferredDiffResolve = (r) => resolve(r as T)
        })
      }
      if (cmd === HOST_IPC_COMMANDS.matcherTemplatize) {
        return new Promise<T>((resolve) => {
          deferredTmplResolve = (r) => resolve(r as T)
        })
      }
      if (cmd === HOST_IPC_COMMANDS.mockLogsQuery) {
        lastQueryFilter = (args?.query as Record<string, unknown>) ?? null
        return cloneJson(logs) as T
      }
      return demoTransport.invoke<T>(cmd, args)
    },
    createChannel: demoTransport.createChannel,
    listen: demoTransport.listen,
  }

  traffic.setClient(new HostClient(raceTransport))
  const pendingDiff = traffic.computeSchemaDiff({ id: 1 }, { id: 'x' })
  assert.equal(traffic.diffing, true)
  traffic.clearSchemaDiff()
  assert.equal(traffic.diffing, false)
  assert.equal(traffic.schemaDiffResult, null)
  deferredDiffResolve?.({ clean: false, diff_count: 1, diffs: [] })
  assert.equal(await pendingDiff, null)
  assert.equal(traffic.schemaDiffResult, null)

  // Multi-word persisted search query passes through untouched without client mis-filtering
  await traffic.queryPersistedLogs({ search: 'GET /api/orders', limit: 200, offset: 0 })
  assert.equal(lastQueryFilter?.search, 'GET /api/orders')

  // In-flight templatizePayload discarded when workspace resets
  const pendingTmpl = traffic.templatizePayload({ email: 'a@b.com' })
  assert.equal(traffic.templatizing, true)
  traffic.resetForWorkspace()
  assert.equal(traffic.templatizing, false)
  deferredTmplResolve?.({ email: '${faker.email()}' })
  assert.equal(await pendingTmpl, null)
})

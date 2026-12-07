import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import {
  HOST_IPC_COMMANDS,
  HostClient,
  createBrowserDemoTransport,
  type HostTransport,
} from '../src/services/hostClient.ts'
import { useBankStore } from '../src/stores/bank.ts'
import { useScenariosStore } from '../src/stores/scenarios.ts'
import { useSyncStore } from '../src/stores/sync.ts'
import { useWorkbenchStore } from '../src/stores/workbench.ts'
import { useWorkspaceStore } from '../src/stores/workspace.ts'
import {
  PROJECT_FORMAT,
  type ScenarioSpec,
  type SimMockProjectEnvelope,
  type SyncPlan,
} from '../src/types/contracts.ts'
import type {
  BankOperationResult,
  DataSourceHealthReport,
  ScenarioExecutionBundle,
  WorkspaceSnapshot,
} from '../src/types/host.ts'
import { createDefaultApiSpec, createDefaultScenarioStep } from '../src/utils/apiDraft.ts'
import {
  bankVarSecretScope,
  createDefaultBankOperation,
  createDefaultBankVariable,
  createDefaultDataSource,
  createDefaultEnvVariable,
  createDefaultEnvironment,
  defaultDatasourceSecretRef,
  defaultPortForDbType,
  defaultSyncTokenSecretRef,
  envSecretScope,
  isValidEntityKey,
  isValidEnvSlug,
  parseSecretRefCandidates,
  parseSecretRefTarget,
  sanitizeEnvSlug,
} from '../src/utils/envBankDraft.ts'
import {
  createDefaultScenario,
  detectMainBankOps,
  duplicateScenarioSpec,
  formatScenarioVariablesJson,
  moveScenarioStep,
  parseScenarioVariablesJson,
  reorderScenarioStep,
  resolveScenarioApi,
  scenarioApiKey,
} from '../src/utils/scenarioDraft.ts'
import {
  applySyncMerge,
  computeLineDiff,
  extractSyncEntity,
  serializeSyncEntity,
} from '../src/utils/syncDiff.ts'

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function makeBaseProject(): SimMockProjectEnvelope {
  return {
    format: PROJECT_FORMAT,
    exported_at: '2026-12-07T00:00:00Z',
    project: {
      code: 'iter3c-demo',
      name: 'Iter3C Demo',
      description: '',
      faker_locale: 'zh_CN',
      base_path: '',
      default_port: 9000,
      global_headers: {},
      upstream_proxy: null,
    },
    directories: ['orders', 'users'],
    environments: [
      {
        slug: 'local-mock',
        name: 'Local Mock',
        scope: 'local',
        is_default: true,
        variables: [
          {
            key: 'BASE_URL',
            default_value: 'http://127.0.0.1:9000',
            is_secret: false,
            description: 'Local URL',
          },
        ],
      },
      {
        slug: 'team-staging',
        name: 'Team Staging',
        scope: 'server',
        is_default: false,
        variables: [
          {
            key: 'BASE_URL',
            default_value: 'https://staging.example.com',
            is_secret: false,
            description: 'Staging URL',
          },
        ],
      },
    ],
    apis: [
      {
        ...createDefaultApiSpec('http', 'orders'),
        method: 'GET',
        path: '/orders/:id',
        name: 'Get Order',
      },
    ],
    bank: {
      datasources: [
        {
          key: 'local_sqlite',
          name: 'Local SQLite',
          scope: 'local',
          managed_by_server: false,
          db_type: 'sqlite',
          host: '',
          port: null,
          database_name: 'datasets/local.sqlite',
          username: '',
          secret_ref: null,
          is_enabled: true,
        },
      ],
      variables: [
        {
          key: 'default_tenant',
          name: 'Default Tenant',
          scope: 'global',
          api_key: null,
          value: 'acme',
          is_secret: false,
          source: 'manual',
        },
      ],
      operations: [
        {
          key: 'count_orders',
          name: 'Count Orders',
          op_type: 'db_query',
          datasource_key: 'local_sqlite',
          sql_text: 'SELECT 1 AS c',
          redis_command: null,
          redis_args: null,
          timeout_ms: 3000,
          max_rows: 100,
          is_write: false,
          capture_rules: [],
        },
      ],
    },
    scenarios: [
      {
        id: 'order-e2e',
        name: 'Order E2E',
        description: '',
        variables: { orderId: '100' },
        setup_steps: [],
        main_steps: [],
        teardown_steps: [],
      },
    ],
    load_plans: [
      {
        id: 'plan-smoke',
        name: 'Smoke Plan',
        scenario_id: 'order-e2e',
        target_env_slug: 'local-mock',
        profile: { mode: 'fixed_vu', max_vus: 5, target_rps: null, duration_sec: 10, stages: [] },
        datasets: [],
        sla_rules: [],
        push_report_to_server: false,
      },
    ],
    assets_manifest: [
      {
        asset_key: 'protos/demo.proto',
        kind: 'proto',
        relative_path: 'protos/demo.proto',
        sha256: 'abc123',
        size_bytes: 128,
        mime_type: 'text/plain',
      },
    ],
  }
}

test('envBankDraft validates slugs/keys, ports, defaults, and Keyring scope/ref parsing', () => {
  assert.equal(isValidEnvSlug('local-mock'), true)
  assert.equal(isValidEnvSlug('prod_us-1'), true)
  assert.equal(isValidEnvSlug(''), false)
  assert.equal(isValidEnvSlug('-bad'), false)
  assert.equal(isValidEnvSlug('UpperCase'), false)

  assert.equal(sanitizeEnvSlug('  My Staging Env! '), 'my-staging-env')
  assert.equal(sanitizeEnvSlug('___Prod_US 1---'), 'prod_us-1')
  assert.equal(sanitizeEnvSlug('!!!'), '')

  assert.equal(isValidEntityKey('local_sqlite'), true)
  assert.equal(isValidEntityKey('orders.query-1'), true)
  assert.equal(isValidEntityKey(''), false)
  assert.equal(isValidEntityKey('bad..key'), false)
  assert.equal(isValidEntityKey('bad key'), false)

  assert.equal(defaultPortForDbType('mysql'), 3306)
  assert.equal(defaultPortForDbType('postgres'), 5432)
  assert.equal(defaultPortForDbType('sqlite'), null)
  assert.equal(defaultPortForDbType('redis'), 6379)

  const envA = createDefaultEnvironment('local', ['local-env'])
  assert.equal(envA.slug, 'local-env-2')
  assert.equal(envA.scope, 'local')

  const secretVar = createDefaultEnvVariable(true)
  assert.equal(secretVar.is_secret, true)
  assert.equal(secretVar.default_value, null)

  const pgDs = createDefaultDataSource('postgres', 'server', ['server_postgres'])
  assert.equal(pgDs.key, 'server_postgres_2')
  assert.equal(pgDs.port, 5432)
  assert.equal(pgDs.managed_by_server, false)
  assert.equal(pgDs.secret_ref, 'keychain://simmock/bank/server_postgres_2/password')

  const bankVar = createDefaultBankVariable(['bank_var'])
  assert.equal(bankVar.key, 'bank_var_2')

  const redisOp = createDefaultBankOperation('redis_cmd', 'local_redis', ['new_redis_cmd'])
  assert.equal(redisOp.key, 'new_redis_cmd_2')
  assert.equal(redisOp.is_write, false)
  assert.equal(redisOp.redis_command, 'GET')

  assert.equal(envSecretScope('team-staging'), 'env/team-staging')
  assert.equal(bankVarSecretScope(), 'bank')
  assert.equal(defaultDatasourceSecretRef('pg_main'), 'keychain://simmock/bank/pg_main/password')
  assert.equal(defaultSyncTokenSecretRef('payments'), 'keychain://simmock/server-sync/payments')
  assert.equal(defaultSyncTokenSecretRef(''), 'keychain://simmock/server-sync/default')

  assert.deepEqual(parseSecretRefTarget('keychain://simmock/bank/pg_main/password'), {
    scope: 'bank/pg_main',
    key: 'password',
  })
  assert.deepEqual(parseSecretRefTarget('keychain://simmock/server-sync/payments'), {
    scope: 'server-sync',
    key: 'payments',
  })
  assert.deepEqual(parseSecretRefTarget('server-sync/token'), {
    scope: 'server-sync',
    key: 'token',
  })
  assert.deepEqual(parseSecretRefTarget('server-sync:token'), {
    scope: 'server-sync',
    key: 'token',
  })
  assert.deepEqual(parseSecretRefTarget('env://demo/staging/API_KEY'), {
    scope: 'env:demo:staging',
    key: 'API_KEY',
  })
  assert.deepEqual(parseSecretRefCandidates('env://demo/staging/API_KEY'), [
    { scope: 'env:demo:staging', key: 'API_KEY' },
    { scope: 'simmock:demo:staging', key: 'API_KEY' },
    { scope: 'demo/staging', key: 'API_KEY' },
    { scope: 'refs', key: 'env://demo/staging/API_KEY' },
  ])
  assert.deepEqual(parseSecretRefTarget('plain_token_key'), {
    scope: 'refs',
    key: 'plain_token_key',
  })
  assert.deepEqual(parseSecretRefCandidates('keychain://simmock/server-sync/payments'), [
    { scope: 'server-sync', key: 'payments' },
    { scope: 'refs', key: 'keychain://simmock/server-sync/payments' },
  ])
  assert.equal(parseSecretRefTarget(''), null)
  assert.equal(parseSecretRefTarget('.'), null)
  assert.equal(parseSecretRefTarget('..'), null)
  assert.equal(parseSecretRefTarget('env://demo/only-two'), null)
  assert.equal(parseSecretRefTarget('keychain://simmock/bank/../password'), null)
  assert.equal(parseSecretRefTarget('keychain://simmock/bank/./password'), null)
  assert.equal(parseSecretRefTarget('keychain://simmock/bank/'), null)
  assert.equal(parseSecretRefTarget('keychain://other/bank/pw'), null)
  assert.equal(parseSecretRefTarget('vault://secret/db'), null)
  assert.equal(parseSecretRefTarget('bank/\nkey'), null)
})

test('syncDiff extracts all 7 entity kinds, computes bounded line diffs, and executes applySyncMerge', () => {
  const local = makeBaseProject()
  const remote = makeBaseProject()

  // All 7 entity kinds extraction
  assert.equal(extractSyncEntity(local, 'dir:orders'), 'orders')
  assert.equal(
    (extractSyncEntity(local, 'env:team-staging') as { slug: string } | undefined)?.slug,
    'team-staging',
  )
  assert.ok(extractSyncEntity(local, 'bank:bank'))
  assert.equal(
    (extractSyncEntity(local, 'api:http:GET:/orders/:id') as { name: string } | undefined)?.name,
    'Get Order',
  )
  assert.equal(
    (extractSyncEntity(local, 'scenario:order-e2e') as { id: string } | undefined)?.id,
    'order-e2e',
  )
  assert.equal(
    (extractSyncEntity(local, 'load_plan:plan-smoke') as { id: string } | undefined)?.id,
    'plan-smoke',
  )
  assert.equal(
    (extractSyncEntity(local, 'asset:protos/demo.proto') as { asset_key: string } | undefined)
      ?.asset_key,
    'protos/demo.proto',
  )
  assert.equal(extractSyncEntity(local, 'api:http:GET:/missing'), undefined)
  assert.equal(serializeSyncEntity(undefined), '')
  assert.equal(serializeSyncEntity(null), '')

  // Line diff normal & large fallback (>400 lines per side)
  const smallDiff = computeLineDiff('a\nb\nc', 'a\nx\nc')
  assert.deepEqual(
    smallDiff.map((l) => `${l.kind}:${l.text}`),
    ['same:a', 'removed:b', 'added:x', 'same:c'],
  )
  const bigA = Array.from({ length: 450 }, (_, idx) => `left-${idx}`).join('\n')
  const bigB = Array.from({ length: 450 }, (_, idx) => `right-${idx}`).join('\n')
  const bigDiff = computeLineDiff(bigA, bigB)
  assert.equal(bigDiff.length, 900)
  assert.equal(bigDiff[0].kind, 'removed')
  assert.equal(bigDiff[450].kind, 'added')

  // Prepare divergence for applySyncMerge
  // - local modified scenario:order-e2e vs remote modified -> conflict (keep_local)
  // - local modified env:team-staging vs remote modified -> conflict (accept_remote)
  // - remote added dir:billing and deleted dir:users -> remote_modified
  // - remote has managed_by_server datasource while local tampered/dropped it
  // - local-mock env is local scope and must remain intact when includeLocalEnvs=false
  local.scenarios[0].description = 'local scenario edit'
  remote.scenarios[0].description = 'remote scenario edit'

  local.environments[1].variables[0].default_value = 'https://local-override.example.com'
  remote.environments[1].variables[0].default_value = 'https://remote-staging.example.com'
  local.environments[0].variables[0].default_value = 'http://127.0.0.1:9999'
  remote.environments[0].variables[0].default_value = 'http://127.0.0.1:8888'

  remote.directories = ['orders', 'billing']
  remote.bank.datasources.push({
    key: 'server_preset_pg',
    name: 'Server Preset PG',
    scope: 'server',
    managed_by_server: true,
    db_type: 'postgres',
    host: 'pg.internal',
    port: 5432,
    database_name: 'prod_ro',
    username: 'ro',
    secret_ref: 'server-preset://bank/server_preset_pg',
    is_enabled: true,
  })

  const plan: SyncPlan = {
    items: [
      {
        kind: 'directory',
        entity_key: 'dir:billing',
        status: 'remote_modified',
        action: 'pull',
        base_hash: null,
        local_hash: null,
        remote_hash: 'h-billing',
        readonly_server_managed: false,
      },
      {
        kind: 'directory',
        entity_key: 'dir:users',
        status: 'remote_modified',
        action: 'pull',
        base_hash: 'h-users',
        local_hash: 'h-users',
        remote_hash: null,
        readonly_server_managed: false,
      },
      {
        kind: 'environment',
        entity_key: 'env:team-staging',
        status: 'conflict',
        action: 'resolve_conflict',
        base_hash: 'h-env-base',
        local_hash: 'h-env-local',
        remote_hash: 'h-env-remote',
        readonly_server_managed: false,
      },
      {
        kind: 'scenario',
        entity_key: 'scenario:order-e2e',
        status: 'conflict',
        action: 'resolve_conflict',
        base_hash: 'h-sc-base',
        local_hash: 'h-sc-local',
        remote_hash: 'h-sc-remote',
        readonly_server_managed: false,
      },
      {
        kind: 'api',
        entity_key: 'api:http:GET:/orders/:id',
        status: 'converged',
        action: 'update_base',
        base_hash: 'h-old',
        local_hash: 'h-same',
        remote_hash: 'h-same',
        readonly_server_managed: false,
      },
    ],
    unchanged_count: 0,
    push_count: 0,
    pull_count: 2,
    converged_count: 1,
    conflict_count: 2,
    skipped_local_envs: ['local-mock'],
  }

  // Missing resolution reports unresolvedConflicts
  const incomplete = applySyncMerge(
    local,
    remote,
    plan,
    { 'env:team-staging': 'accept_remote' },
    false,
  )
  assert.deepEqual(incomplete.unresolvedConflicts, ['scenario:order-e2e'])

  // Complete resolutions
  const merged = applySyncMerge(
    local,
    remote,
    plan,
    {
      'env:team-staging': 'accept_remote',
      'scenario:order-e2e': 'keep_local',
    },
    false,
  )
  assert.deepEqual(merged.unresolvedConflicts, [])
  assert.deepEqual(merged.acknowledgedKeys.sort(), [
    'api:http:GET:/orders/:id',
    'dir:billing',
    'dir:users',
    'env:team-staging',
    'scenario:order-e2e',
  ])
  assert.deepEqual(merged.mergedProject.directories, ['orders', 'billing'])
  assert.equal(
    merged.mergedProject.environments.find((e) => e.slug === 'team-staging')?.variables[0]
      .default_value,
    'https://remote-staging.example.com',
  )
  assert.equal(
    merged.mergedProject.environments.find((e) => e.slug === 'local-mock')?.variables[0]
      .default_value,
    'http://127.0.0.1:9999',
  )
  assert.equal(merged.mergedProject.scenarios[0].description, 'local scenario edit')
  assert.equal(
    merged.mergedProject.bank.datasources.find((ds) => ds.key === 'server_preset_pg')
      ?.managed_by_server,
    true,
  )
})

test('scenarioDraft handles creation, duplication, step reorder/phase move, and simmock-runner aligned detectMainBankOps', () => {
  const project = makeBaseProject()
  const grpcApi = createDefaultApiSpec('grpc', 'orders')
  grpcApi.path = ''
  grpcApi.name = 'Get Quote'
  grpcApi.grpc = {
    proto_asset_key: 'protos/demo.proto',
    service: 'demo.Commerce',
    method_name: 'GetQuote',
    call_type: 'unary',
    use_reflection: false,
  }
  const grpcIndirectOp = createDefaultScenarioStep('bank_op')
  grpcIndirectOp.operation_key = 'grpc_pre_audit'
  grpcApi.pre_steps.push(grpcIndirectOp)
  project.apis.push(grpcApi)

  assert.equal(scenarioApiKey(project.apis[0]), 'GET:/orders/:id')
  assert.equal(scenarioApiKey(grpcApi), '/demo.Commerce/GetQuote')
  assert.equal(resolveScenarioApi(project, 'get:/orders/:id')?.name, 'Get Order')
  assert.equal(resolveScenarioApi(project, 'POST:/demo.Commerce/GetQuote')?.name, 'Get Quote')
  assert.equal(resolveScenarioApi(project, 'GRPC:demo.Commerce/GetQuote')?.name, 'Get Quote')
  assert.equal(resolveScenarioApi(project, 'demo.Commerce/GetQuote')?.name, 'Get Quote')
  assert.equal(resolveScenarioApi(project, 'Get Quote')?.name, 'Get Quote')
  assert.equal(resolveScenarioApi(project, 'http:GET:/orders/:id'), undefined)

  // Indirect bank_op inside API post_steps vs ignored Mock defaultStub.pre_steps
  const opStepPost = createDefaultScenarioStep('bank_op')
  opStepPost.operation_key = 'count_orders'
  const opStepStub = createDefaultScenarioStep('bank_op')
  opStepStub.operation_key = 'stub_seed_check_ignored'
  project.apis[0].post_steps.push(opStepPost)
  project.apis[0].examples[0].pre_steps.push(opStepStub)

  // Cyclic API call inside pre_steps must not infinite-loop
  const selfRefStep = createDefaultScenarioStep('api_call')
  selfRefStep.api_key = 'GET:/orders/:id'
  project.apis[0].pre_steps.push(selfRefStep)

  const created = createDefaultScenario(['new-scenario'])
  assert.equal(created.id, 'new-scenario-2')

  const directOp = createDefaultScenarioStep('bank_op')
  directOp.operation_key = 'direct_cleanup'
  const apiCallStep = createDefaultScenarioStep('api_call')
  apiCallStep.api_key = 'GET:/orders/:id'
  const grpcCallStep = createDefaultScenarioStep('api_call')
  grpcCallStep.api_key = 'demo.Commerce/GetQuote'
  const delayStep = createDefaultScenarioStep('delay')

  let scenario: ScenarioSpec = {
    ...created,
    setup_steps: [delayStep],
    main_steps: [directOp, apiCallStep, grpcCallStep],
    teardown_steps: [],
  }

  assert.deepEqual(detectMainBankOps(scenario, project), [
    'count_orders',
    'direct_cleanup',
    'grpc_pre_audit',
  ])

  // Reorder inside main_steps
  const reordered = reorderScenarioStep(scenario, 'main', 0, 1)
  assert.equal(reordered.main_steps[0].kind, 'api_call')
  assert.equal(reordered.main_steps[1].kind, 'bank_op')
  // Original remains unmutated
  assert.equal(scenario.main_steps[0].kind, 'bank_op')

  // Move across phases: main -> teardown (including non-finite targetIndex guard)
  scenario = moveScenarioStep(reordered, 'main', 1, 'teardown', Number.NaN)
  assert.equal(scenario.main_steps.length, 2)
  assert.equal(scenario.teardown_steps.length, 1)
  assert.equal(scenario.teardown_steps[0].operation_key, 'direct_cleanup')
  assert.deepEqual(detectMainBankOps(scenario, project), ['count_orders', 'grpc_pre_audit'])

  // Duplicate scenario
  const dup = duplicateScenarioSpec(scenario, [scenario.id])
  assert.equal(dup.id, `${scenario.id}-copy`)
  assert.ok(dup.name.endsWith('(Copy)'))

  // Variables JSON helpers
  assert.deepEqual(parseScenarioVariablesJson('  '), { ok: true, variables: {} })
  assert.deepEqual(parseScenarioVariablesJson('{"foo":"bar","n":1}'), {
    ok: true,
    variables: { foo: 'bar', n: 1 },
  })
  assert.equal(parseScenarioVariablesJson('[1,2]').ok, false)
  assert.equal(parseScenarioVariablesJson('{bad').ok, false)
  assert.equal(formatScenarioVariablesJson({ a: 1 }), '{\n  "a": 1\n}')
})

test('workspace store CRUD mutators enforce managed_by_server and secret hygiene, and workbench modal toggles', async () => {
  setActivePinia(createPinia())
  const demoTransport = createBrowserDemoTransport()
  const client = new HostClient(demoTransport)

  const workspace = useWorkspaceStore()
  const workbench = useWorkbenchStore()
  workspace.setClient(client)

  await workspace.refreshWorkspaces()
  await workspace.selectWorkspace('demo-workspace')

  // Workbench env manager modal state
  assert.equal(workbench.envManagerModalOpen, false)
  assert.equal(workbench.hasOpenModal, false)
  workbench.setEnvManagerModalOpen(true)
  assert.equal(workbench.envManagerModalOpen, true)
  assert.equal(workbench.hasOpenModal, true)
  workbench.setEnvManagerModalOpen(false)

  // Environment CRUD + secret hygiene
  const addedEnv = workspace.upsertEnvironment({
    slug: 'qa-server',
    name: 'QA Server',
    scope: 'server',
    is_default: true,
    variables: [
      {
        key: 'API_SECRET',
        default_value: 'should-be-stripped',
        is_secret: true,
        description: '',
      },
    ],
  })
  assert.ok(addedEnv !== null)
  assert.equal(addedEnv.variables[0].default_value, null)
  assert.equal(
    workspace.activeEnvironments.find((e) => e.slug === 'qa-server')?.is_default,
    true,
  )
  assert.equal(
    workspace.activeEnvironments.find((e) => e.slug === 'local-mock')?.is_default,
    false,
  )
  assert.equal(workspace.setDefaultEnvironment('local-mock'), true)
  assert.equal(
    workspace.activeEnvironments.find((e) => e.slug === 'local-mock')?.is_default,
    true,
  )
  assert.equal(workspace.deleteEnvironment('qa-server'), true)
  assert.equal(workspace.deleteEnvironment('nonexistent'), false)

  // Reconcile activeEnvSlug on rename and deletion after saveWorkspace
  await workspace.saveWorkspace()
  await workspace.setActiveEnv('local-mock')
  assert.equal(workspace.activeEnvSlug, 'local-mock')
  const existingLocal = workspace.activeEnvironments.find((e) => e.slug === 'local-mock')!
  assert.ok(workspace.upsertEnvironment({ ...existingLocal, slug: 'local-renamed' }, 'local-mock'))
  const savedAfterRename = await workspace.saveWorkspace()
  assert.equal(savedAfterRename?.record.active_env_slug, 'local-renamed')
  assert.equal(workspace.activeEnvSlug, 'local-renamed')

  assert.equal(workspace.deleteEnvironment('local-renamed'), true)
  const savedAfterDelete = await workspace.saveWorkspace()
  assert.equal(savedAfterDelete?.record.active_env_slug, null)
  assert.equal(workspace.activeEnvSlug, null)

  // Datasource CRUD + managed_by_server protection
  workspace.mutateDraftProject((proj) => {
    proj.bank.datasources.push({
      key: 'preset_pg',
      name: 'Server Managed PG',
      scope: 'server',
      managed_by_server: true,
      db_type: 'postgres',
      host: 'pg.internal',
      port: 5432,
      database_name: 'prod',
      username: 'ro',
      secret_ref: 'server-preset://bank/preset_pg',
      is_enabled: true,
    })
  })
  assert.equal(
    workspace.upsertDatasource({
      key: 'preset_pg',
      name: 'Attempted Override',
      scope: 'local',
      managed_by_server: false,
      db_type: 'postgres',
      host: 'evil.local',
      port: 5432,
      database_name: 'evil',
      username: 'root',
      secret_ref: null,
      is_enabled: true,
    }),
    null,
  )
  assert.equal(workspace.deleteDatasource('preset_pg'), false)
  assert.ok(
    workspace.upsertDatasource(createDefaultDataSource('mysql', 'local')) !== null,
  )
  assert.equal(workspace.deleteDatasource('local_mysql'), true)

  // Bank Variable CRUD + secret hygiene
  const addedBankVar = workspace.upsertBankVariable({
    key: 'db_token',
    name: 'DB Token',
    scope: 'global',
    api_key: null,
    value: 'strip-me',
    is_secret: true,
    source: 'manual',
  })
  assert.equal(addedBankVar?.value, null)
  assert.equal(workspace.deleteBankVariable('global', null, 'db_token'), true)

  // Bank Operation CRUD
  const addedOp = workspace.upsertBankOperation(
    createDefaultBankOperation('redis_cmd', 'local_sqlite'),
  )
  assert.ok(addedOp !== null)
  assert.equal(workspace.deleteBankOperation(addedOp.key), true)

  // Scenario CRUD
  const newScenario = createDefaultScenario(workspace.activeScenarios.map((s) => s.id))
  assert.ok(workspace.upsertScenario(newScenario) !== null)
  const dupScenario = workspace.duplicateScenario(newScenario.id)
  assert.ok(dupScenario !== null)
  assert.equal(workspace.deleteScenario(dupScenario.id), true)
  assert.equal(workspace.deleteScenario(newScenario.id), true)

  // Secret key cache pruning across Iter3C shared scopes on workspace switch & close
  await workspace.setSecretValue('env/local-mock', 'API_KEY', 'val-1')
  await workspace.setSecretValue('bank', 'db_var', 'val-2')
  await workspace.setSecretValue('bank/local_sqlite', 'password', 'val-3')
  await workspace.setSecretValue('server-sync', 'demo-commerce', 'val-4')
  await workspace.setSecretValue('unrelated-global', 'keep_me', 'val-5')
  assert.ok(workspace.secretKeyCache['env/local-mock']?.includes('API_KEY'))
  assert.ok(workspace.secretKeyCache['bank']?.includes('db_var'))
  assert.ok(workspace.secretKeyCache['bank/local_sqlite']?.includes('password'))
  assert.ok(workspace.secretKeyCache['server-sync']?.includes('demo-commerce'))

  // Saving same workspace keeps Iter3C secret cache intact
  await workspace.saveWorkspace()
  assert.ok(workspace.secretKeyCache['env/local-mock']?.includes('API_KEY'))

  // Creating/switching to a second workspace clears previous workspace's Iter3C secret scopes
  const wsTwo = await workspace.createWorkspace('/demo/second-ws', 'second-ws', 'Second WS', 9102)
  assert.ok(wsTwo !== null)
  assert.equal(workspace.secretKeyCache['env/local-mock'], undefined)
  assert.equal(workspace.secretKeyCache['bank'], undefined)
  assert.equal(workspace.secretKeyCache['bank/local_sqlite'], undefined)
  assert.equal(workspace.secretKeyCache['server-sync'], undefined)
  assert.deepEqual(workspace.secretKeyCache['unrelated-global'], ['keep_me'])

  // Closing workspace also prunes Iter3C secret scopes
  await workspace.setSecretValue('env/local-mock', 'SECOND_KEY', 'val-6')
  assert.ok(workspace.secretKeyCache['env/local-mock']?.includes('SECOND_KEY'))
  await workspace.closeWorkspace(wsTwo.record.id)
  assert.equal(workspace.secretKeyCache['env/local-mock'], undefined)
})

test('sync store executes pull -> conflict -> resolve -> commit -> push and enforces dirty/stale/concurrency guards', async () => {
  setActivePinia(createPinia())
  const baseDemo = createBrowserDemoTransport()
  let remoteProjectState = makeBaseProject()
  remoteProjectState.apis[0].description = 'remote change'
  let localCommitted = false
  let commitCalls = 0
  let pushCalls = 0
  let delayedPullResolve: ((val: SimMockProjectEnvelope) => void) | null = null

  const transport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.syncPull) {
        if (String(args?.projectId ?? '') === 'slow-proj') {
          return new Promise<T>((resolve) => {
            delayedPullResolve = (val) => resolve(val as T)
          })
        }
        return cloneJson(remoteProjectState) as T
      }
      if (cmd === HOST_IPC_COMMANDS.syncComputePlan) {
        const plan: SyncPlan = localCommitted
          ? {
              items: [
                {
                  kind: 'api',
                  entity_key: 'api:http:GET:/orders/:id',
                  status: 'local_modified',
                  action: 'push',
                  base_hash: 'h-remote',
                  local_hash: 'h-local',
                  remote_hash: 'h-remote',
                  readonly_server_managed: false,
                },
              ],
              unchanged_count: 0,
              push_count: 1,
              pull_count: 0,
              converged_count: 0,
              conflict_count: 0,
              skipped_local_envs: ['local-mock'],
            }
          : {
              items: [
                {
                  kind: 'api',
                  entity_key: 'api:http:GET:/orders/:id',
                  status: 'conflict',
                  action: 'resolve_conflict',
                  base_hash: 'h-base',
                  local_hash: 'h-local',
                  remote_hash: 'h-remote',
                  readonly_server_managed: false,
                },
              ],
              unchanged_count: 0,
              push_count: 0,
              pull_count: 0,
              converged_count: 0,
              conflict_count: 1,
              skipped_local_envs: ['local-mock'],
            }
        return plan as T
      }
      if (cmd === HOST_IPC_COMMANDS.syncCommitResolution) {
        commitCalls += 1
        localCommitted = true
        return baseDemo.invoke<T>(cmd, args)
      }
      if (cmd === HOST_IPC_COMMANDS.syncPush) {
        pushCalls += 1
        return {
          plan: {
            items: [],
            unchanged_count: 1,
            push_count: 0,
            pull_count: 0,
            converged_count: 0,
            conflict_count: 0,
            skipped_local_envs: ['local-mock'],
          },
          pushed: true,
          updated_base_hashes: { 'api:http:GET:/orders/:id': 'h-local' },
          server_response: { ok: true },
        } as T
      }
      return baseDemo.invoke<T>(cmd, args)
    },
    createChannel: baseDemo.createChannel,
    listen: baseDemo.listen,
  }

  const client = new HostClient(transport)
  const workspace = useWorkspaceStore()
  const syncStore = useSyncStore()
  workspace.setClient(client)
  syncStore.setClient(client)

  await workspace.refreshWorkspaces()
  await workspace.selectWorkspace('demo-workspace')
  syncStore.syncFromActiveWorkspace()
  assert.equal(syncStore.tokenSecretRef, 'keychain://simmock/server-sync/demo-commerce')

  // Missing config validation
  const missingPlan = await syncStore.pullAndComputePlan()
  assert.equal(missingPlan, null)
  assert.equal(syncStore.lastError?.code, 'desktop.invalid_input')

  // Pull & detect conflict
  syncStore.serverUrl = 'https://sync.example.com'
  syncStore.projectId = 'proj-1'
  const plan = await syncStore.pullAndComputePlan()
  assert.equal(plan?.conflict_count, 1)
  assert.equal(syncStore.planSnapshotRevision, workspace.persistedRevision)
  assert.equal(syncStore.selectedEntityKey, 'api:http:GET:/orders/:id')
  assert.equal(syncStore.canApplyCommit, false)

  // Bulk resolveAllConflicts & individual setResolution
  syncStore.resolveAllConflicts('accept_remote')
  assert.equal(syncStore.resolutions['api:http:GET:/orders/:id'], 'accept_remote')
  syncStore.setResolution('api:http:GET:/orders/:id', 'keep_local')
  assert.equal(syncStore.canApplyCommit, true)

  // Dirty workspace guard blocks applyPullAndResolutions and pushToServer without IPC calls
  workspace.mutateDraftProject((proj) => {
    proj.project.description = 'unsaved edit'
  })
  assert.equal(workspace.isDirty, true)
  assert.equal(syncStore.canApplyCommit, false)
  assert.equal(await syncStore.applyPullAndResolutions(), null)
  assert.equal(syncStore.lastError?.code, 'desktop.sync_dirty_workspace')
  assert.equal(commitCalls, 0)
  assert.equal(await syncStore.pushToServer(), null)
  assert.equal(syncStore.lastError?.code, 'desktop.sync_dirty_workspace')
  assert.equal(pushCalls, 0)

  // Saving workspace advances persistedRevision so the old plan is detected as stale
  await workspace.saveWorkspace()
  assert.equal(workspace.isDirty, false)
  assert.notEqual(syncStore.planSnapshotRevision, workspace.persistedRevision)
  assert.equal(syncStore.canApplyCommit, false)
  assert.equal(await syncStore.applyPullAndResolutions(), null)
  assert.equal(syncStore.lastError?.code, 'desktop.sync_stale_plan')
  assert.equal(commitCalls, 0)

  // Recomputing plan aligns planSnapshotRevision and unlocks commit
  await syncStore.recomputePlan()
  assert.equal(syncStore.planSnapshotRevision, workspace.persistedRevision)
  assert.equal(syncStore.canApplyCommit, true)

  const committedSnap: WorkspaceSnapshot | null = await syncStore.applyPullAndResolutions()
  assert.ok(committedSnap !== null)
  assert.equal(commitCalls, 1)
  assert.equal(workspace.isDirty, false)
  assert.equal(syncStore.syncPlan?.push_count, 1)
  assert.equal(syncStore.canPush, true)

  // Push to server clears stale remoteProject/syncPlan while preserving lastOutcome
  const pushOutcome = await syncStore.pushToServer()
  assert.equal(pushOutcome?.pushed, true)
  assert.equal(pushCalls, 1)
  assert.equal(syncStore.lastOutcome?.pushed, true)
  assert.equal(syncStore.remoteProject, null)
  assert.equal(syncStore.syncPlan, null)
  assert.equal(syncStore.planSnapshotRevision, null)
  assert.equal(syncStore.canPush, false)

  // Concurrent pull + push must NOT leave `pulling` stuck true
  syncStore.projectId = 'slow-proj'
  const slowPull = syncStore.pullAndComputePlan()
  assert.equal(syncStore.pulling, true)
  const concurrentPush = await syncStore.pushToServer()
  assert.equal(concurrentPush?.pushed, true)
  assert.equal(syncStore.pulling, true)
  delayedPullResolve?.(makeBaseProject())
  const finishedSlowPull = await slowPull
  assert.ok(finishedSlowPull !== null)
  assert.equal(syncStore.pulling, false)

  // Blocked push (pushed === false) clears stale remoteProject and leaves plan ready for review
  let blockNextPush = false
  const origInvoke = transport.invoke.bind(transport)
  transport.invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === HOST_IPC_COMMANDS.syncPush && blockNextPush) {
      return {
        plan: {
          items: [
            {
              kind: 'api',
              entity_key: 'api:http:GET:/orders/:id',
              status: 'conflict',
              action: 'resolve_conflict',
              base_hash: 'h-base',
              local_hash: 'h-local',
              remote_hash: 'h-remote-2',
              readonly_server_managed: false,
            },
          ],
          unchanged_count: 0,
          push_count: 0,
          pull_count: 0,
          converged_count: 0,
          conflict_count: 1,
          skipped_local_envs: ['local-mock'],
        },
        pushed: false,
        updated_base_hashes: {},
        server_response: null,
      } as T
    }
    return origInvoke<T>(cmd, args)
  }

  // Pull a remote snapshot first, then hit a blocked push
  syncStore.projectId = 'proj-1'
  await syncStore.pullAndComputePlan()
  assert.ok(syncStore.remoteProject !== null)
  blockNextPush = true
  const blockedOutcome = await syncStore.pushToServer()
  assert.equal(blockedOutcome?.pushed, false)
  assert.equal(syncStore.remoteProject, null)
  assert.equal(syncStore.syncPlan?.conflict_count, 1)
  assert.equal(syncStore.lastOutcome?.pushed, false)
  blockNextPush = false

  // Re-pull & recompute clears prior push outcome
  await syncStore.pullAndComputePlan()
  assert.equal(syncStore.lastOutcome, null)
  syncStore.lastOutcome = blockedOutcome
  await syncStore.recomputePlan()
  assert.equal(syncStore.lastOutcome, null)

  // Stale pull cancellation when reset/workspace changes
  syncStore.projectId = 'slow-proj'
  const stalePromise = syncStore.pullAndComputePlan()
  assert.equal(syncStore.pulling, true)
  syncStore.resetForWorkspace()
  assert.equal(syncStore.pulling, false)
  delayedPullResolve?.(makeBaseProject())
  const staleResult = await stalePromise
  assert.equal(staleResult, null)
  assert.equal(syncStore.remoteProject, null)
  assert.equal(syncStore.planSnapshotRevision, null)
})

test('bank and scenarios stores run operations/scenarios and guard against stale responses', async () => {
  setActivePinia(createPinia())
  const baseDemo = createBrowserDemoTransport()
  let slowBankResolve: ((val: DataSourceHealthReport) => void) | null = null
  let slowScenarioResolve: ((val: ScenarioExecutionBundle) => void) | null = null

  const transport: HostTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === HOST_IPC_COMMANDS.bankTestDatasource && args?.datasourceKey === 'slow_ds') {
        return new Promise<T>((resolve) => {
          slowBankResolve = (val) => resolve(val as T)
        })
      }
      if (
        cmd === HOST_IPC_COMMANDS.scenarioExecute &&
        (args?.req as { scenario_id?: string } | undefined)?.scenario_id === 'slow-sc'
      ) {
        return new Promise<T>((resolve) => {
          slowScenarioResolve = (val) => resolve(val as T)
        })
      }
      return baseDemo.invoke<T>(cmd, args)
    },
    createChannel: baseDemo.createChannel,
    listen: baseDemo.listen,
  }

  const client = new HostClient(transport)
  const workspace = useWorkspaceStore()
  const bankStore = useBankStore()
  const scenariosStore = useScenariosStore()
  workspace.setClient(client)
  bankStore.setClient(client)
  scenariosStore.setClient(client)

  await workspace.refreshWorkspaces()
  await workspace.selectWorkspace('demo-workspace')

  // Bank datasource test & operation execute
  const health = await bankStore.testDatasource('local_sqlite')
  assert.equal(health?.ok, true)
  assert.equal(bankStore.healthByKey.local_sqlite?.ok, true)

  bankStore.setOpVarsDraft('count_orders', '{"min":1}')
  const opRes: BankOperationResult | null = await bankStore.executeOperation('count_orders', {
    min: 1,
  })
  assert.equal(opRes?.operation_key, 'count_orders')
  assert.equal(bankStore.execResultByKey.count_orders?.sql?.row_count, 1)

  // Missing datasource records per-key error
  const failedDs = await bankStore.testDatasource('missing_ds')
  assert.equal(failedDs, null)
  assert.equal(bankStore.testErrorByKey.missing_ds?.code, 'desktop.not_found')

  // Stale bank guard on workspace reset
  const slowBankPromise = bankStore.testDatasource('slow_ds')
  assert.equal(bankStore.testingByKey.slow_ds, true)
  bankStore.resetForWorkspace()
  assert.equal(bankStore.testingByKey.slow_ds, undefined)
  slowBankResolve?.({ datasource_key: 'slow_ds', db_type: 'postgres', ok: true, latency_ms: 1 })
  assert.equal(await slowBankPromise, null)
  assert.equal(bankStore.healthByKey.slow_ds, undefined)

  // Scenario selection, override vars, and execution
  scenariosStore.selectScenario('order-smoke')
  assert.equal(scenariosStore.selectedScenarioId, 'order-smoke')
  scenariosStore.setOverrideVarsDraft('order-smoke', '{"user":"alice"}')
  const bundle = await scenariosStore.runScenario('order-smoke', 'local-mock', { user: 'alice' })
  assert.equal(bundle?.report.passed, true)
  assert.equal(scenariosStore.bundleById['order-smoke']?.report.env_slug, 'local-mock')
  assert.deepEqual(scenariosStore.bundleById['order-smoke']?.report.final_vars, { user: 'alice' })

  // Stale scenario guard on workspace reset
  const slowScPromise = scenariosStore.runScenario('slow-sc')
  assert.equal(scenariosStore.runningById['slow-sc'], true)
  scenariosStore.resetForWorkspace()
  assert.equal(scenariosStore.selectedScenarioId, null)
  slowScenarioResolve?.({
    report: {
      scenario_id: 'slow-sc',
      scenario_name: 'Slow',
      env_slug: 'local-mock',
      passed: true,
      duration_ms: 1,
      setup_results: [],
      main_results: [],
      teardown_results: [],
      final_vars: {},
      failed_assertions: 0,
      error: null,
      main_bank_ops: [],
    },
    main_bank_op_warnings: [],
  })
  assert.equal(await slowScPromise, null)
  assert.equal(scenariosStore.bundleById['slow-sc'], undefined)

  // Rename and delete scenario state cleanup
  scenariosStore.selectScenario('order-smoke')
  scenariosStore.setOverrideVarsDraft('order-smoke', '{"k":1}')
  await scenariosStore.runScenario('order-smoke', 'local-mock', { k: 1 })
  assert.ok(scenariosStore.bundleById['order-smoke'])
  scenariosStore.renameScenarioState('order-smoke', 'order-renamed')
  assert.equal(scenariosStore.selectedScenarioId, 'order-renamed')
  assert.equal(scenariosStore.overrideVarsDraftById['order-smoke'], undefined)
  assert.equal(scenariosStore.overrideVarsDraftById['order-renamed'], '{"k":1}')
  assert.equal(scenariosStore.bundleById['order-smoke'], undefined)
  assert.ok(scenariosStore.bundleById['order-renamed'])

  scenariosStore.deleteScenarioState('order-renamed')
  assert.equal(scenariosStore.selectedScenarioId, null)
  assert.equal(scenariosStore.overrideVarsDraftById['order-renamed'], undefined)
  assert.equal(scenariosStore.bundleById['order-renamed'], undefined)
})

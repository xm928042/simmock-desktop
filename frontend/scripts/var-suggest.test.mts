import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { setLocale } from '../src/i18n/index.ts'
import { createBrowserDemoTransport, HostClient } from '../src/services/hostClient.ts'
import type { SimMockProjectEnvelope } from '../src/types/contracts.ts'
import {
  COMMON_HEADER_NAMES,
  getHeaderValueSuggestions,
} from '../src/utils/httpDebugHelpers.ts'
import {
  LANG_ID,
  TEMPLATE_COMPLETION_LANGUAGES,
  disposeTplCompletion,
  registerTplCompletion,
  setCompletionCaptureVars,
  setCompletionEnvVars,
  setCompletionWorkspaceVars,
} from '../src/utils/tplCompletionProvider.ts'
import {
  loadTemplateFunctionCatalog,
  resetTemplateFunctionCatalogCache,
} from '../src/utils/templateCatalog.ts'
import { collectWorkspaceVarCatalog } from '../src/utils/varContext.ts'
import {
  autoCloseTemplateBrace,
  buildVarSuggestions,
  insertSuggestion,
  placeSuggestDetailCard,
  resolveStaticSuggestions,
  resolveVarPreview,
  typedTemplateFragment,
  type VarSuggestContext,
} from '../src/utils/varSuggest.ts'

const SAMPLE_FUNCTIONS = [
  {
    name: 'uuid',
    category: 'id',
    signature: 'uuid()',
    returns: 'any',
    description: '生成 UUID',
    description_en: 'Generate UUID',
    example: '${uuid()}',
  },
  {
    name: 'random_int',
    category: 'random',
    signature: 'random_int(min, max)',
    returns: 'any',
    description: '生成随机整数',
    description_en: 'Generate random integer',
    example: '${random_int(min, max)}',
  },
  {
    name: 'faker.name',
    category: 'faker',
    signature: 'faker.name()',
    returns: 'str',
    description: '随机姓名',
    description_en: 'Random full name',
    example: '${faker.name()}',
  },
  {
    name: 'faker.id_card_cn',
    category: 'faker',
    signature: 'faker.id_card_cn()',
    returns: 'str',
    description: '身份证号（仅 zh_CN 语种）',
    description_en: 'China ID card (zh_CN only)',
    example: '${faker.id_card_cn()}',
  },
]

function makeContext(overrides: Partial<VarSuggestContext> = {}): VarSuggestContext {
  return {
    mode: 'request',
    envVars: [
      { key: 'BASE_URL', envName: 'Local', valuePreview: 'http://127.0.0.1:9000', isSecret: false },
      { key: 'API_TOKEN', envName: 'Local', valuePreview: null, isSecret: true },
    ],
    globalVars: [
      { name: 'tenant_id', description: '租户 ID', valuePreview: 't_01', isSecret: false },
      { name: 'db_secret', description: '数据库密码', valuePreview: null, isSecret: true },
    ],
    interfaceVars: [{ name: 'order_id', description: '提取的订单 ID', valuePreview: null, isSecret: false }],
    functions: SAMPLE_FUNCTIONS,
    locale: 'zh-CN',
    ...overrides,
  }
}

test('typedTemplateFragment detects unclosed fragments including ${|} and rejects closed spans', () => {
  assert.equal(typedTemplateFragment('${'), '')
  assert.equal(typedTemplateFragment('Bearer ${'), '')
  assert.equal(typedTemplateFragment('${vars.'), 'vars.')
  assert.equal(typedTemplateFragment('${vars.gl'), 'vars.gl')
  assert.equal(typedTemplateFragment('${用户_id'), '用户_id')
  assert.equal(typedTemplateFragment('${vars.a} hello'), null)
  assert.equal(typedTemplateFragment('plain text'), null)
  assert.equal(typedTemplateFragment('Bearer ${tok'), 'tok')
  // Bare $ trigger with guardrails
  assert.equal(typedTemplateFragment('$'), '')
  assert.equal(typedTemplateFragment('Bearer $'), '')
  assert.equal(typedTemplateFragment('$vars.gl'), 'vars.gl')
  assert.equal(typedTemplateFragment('$用户'), '用户')
  assert.equal(typedTemplateFragment('$$'), null)
  assert.equal(typedTemplateFragment('$$foo'), null)
  assert.equal(typedTemplateFragment('$100'), null)
  assert.equal(typedTemplateFragment('$ '), null)
  assert.equal(typedTemplateFragment('$${vars.gl'), 'vars.gl')
})

test('insertSuggestion consumes adjacent closing brace and handles namespaces and parameterized functions', () => {
  // Core screenshot case: ${|} must NOT produce ${vars.API_TOKEN}}
  const insideBraces = insertSuggestion('${}', 2, {
    insertText: 'vars.API_TOKEN',
    hasArgs: false,
    keepOpen: false,
  })
  assert.equal(insideBraces.text, '${vars.API_TOKEN}')
  assert.equal(insideBraces.caret, '${vars.API_TOKEN}'.length)
  assert.equal(insideBraces.reopenSuggest, false)

  // Normal trailing fragment
  const trailing = insertSuggestion('Bearer ${tok', 12, {
    insertText: 'vars.API_TOKEN',
    hasArgs: false,
    keepOpen: false,
  })
  assert.equal(trailing.text, 'Bearer ${vars.API_TOKEN}')
  assert.equal(trailing.caret, 'Bearer ${vars.API_TOKEN}'.length)

  // Namespace stays inside braces and requests re-opening suggestions
  const ns = insertSuggestion('${}', 2, {
    insertText: 'vars.',
    hasArgs: false,
    keepOpen: true,
  })
  assert.equal(ns.text, '${vars.}')
  assert.equal(ns.caret, '${vars.'.length)
  assert.equal(ns.reopenSuggest, true)

  // Parameterized function places caret inside parentheses
  const withArgs = insertSuggestion('${}', 2, {
    insertText: 'random_int()',
    hasArgs: true,
    keepOpen: false,
  })
  assert.equal(withArgs.text, '${random_int()}')
  assert.equal(withArgs.caret, '${random_int('.length)
  assert.equal(withArgs.reopenSuggest, false)

  // Zero-arg function places caret after closing brace
  const zeroArgs = insertSuggestion('${}', 2, {
    insertText: 'uuid()',
    hasArgs: false,
    keepOpen: false,
  })
  assert.equal(zeroArgs.text, '${uuid()}')
  assert.equal(zeroArgs.caret, '${uuid()}'.length)

  // Screenshot case: selecting old variable inside ${...} and picking a new variable
  const replaceSelected = insertSuggestion('${vars.bank_varasd}', 2, {
    insertText: 'vars.BASE_URL',
    hasArgs: false,
    keepOpen: false,
  }, 18)
  assert.equal(replaceSelected.text, '${vars.BASE_URL}')
  assert.equal(replaceSelected.caret, '${vars.BASE_URL}'.length)

  // Caret at start or middle inside existing ${...} without selection
  const replaceFromStart = insertSuggestion('${vars.bank_varasd}', 2, {
    insertText: 'vars.BASE_URL',
    hasArgs: false,
    keepOpen: false,
  }, 2)
  assert.equal(replaceFromStart.text, '${vars.BASE_URL}')
  assert.equal(replaceFromStart.caret, '${vars.BASE_URL}'.length)

  const replaceFromMiddle = insertSuggestion('${vars.bank_varasd}', 7, {
    insertText: 'random_int()',
    hasArgs: true,
    keepOpen: false,
  }, 7)
  assert.equal(replaceFromMiddle.text, '${random_int()}')
  assert.equal(replaceFromMiddle.caret, '${random_int('.length)

  // Namespace keepOpen replacing an existing variable inside braces
  const replaceWithNs = insertSuggestion('${vars.bank_varasd}', 2, {
    insertText: 'faker.',
    hasArgs: false,
    keepOpen: true,
  }, 18)
  assert.equal(replaceWithNs.text, '${faker.}')
  assert.equal(replaceWithNs.caret, '${faker.'.length)
  assert.equal(replaceWithNs.reopenSuggest, true)

  // Multiple placeholders on the same line: replacing first preserves second
  const multi = insertSuggestion('${vars.a} + ${vars.b}', 2, {
    insertText: 'vars.BASE_URL',
    hasArgs: false,
    keepOpen: false,
  }, 8)
  assert.equal(multi.text, '${vars.BASE_URL} + ${vars.b}')

  // Stops at next ${ so later placeholder closing brace is preserved
  const nextOpen = insertSuggestion('${vars.gl ${other}', 9, {
    insertText: 'vars.BASE_URL',
    hasArgs: false,
    keepOpen: false,
  }, 9)
  assert.equal(nextOpen.text, '${vars.BASE_URL} ${other}')

  // Does not swallow outer JSON closing brace when string quote is unclosed
  const jsonInline = insertSuggestion('{"a": "${foo", "b": 1}', 12, {
    insertText: 'vars.BASE_URL',
    hasArgs: false,
    keepOpen: false,
  }, 12)
  assert.equal(jsonInline.text, '{"a": "${vars.BASE_URL}", "b": 1}')

  const jsonMultiline = insertSuggestion('{\n  "id": "${"\n}', 13, {
    insertText: 'vars.BASE_URL',
    hasArgs: false,
    keepOpen: false,
  }, 13)
  assert.equal(jsonMultiline.text, '{\n  "id": "${vars.BASE_URL}"\n}')

  // Bare $ replacement upgrades cleanly into ${...} while preserving args/namespace cursor logic
  const bareVar = insertSuggestion('$', 1, {
    insertText: 'vars.BASE_URL',
    hasArgs: false,
    keepOpen: false,
  }, 1)
  assert.equal(bareVar.text, '${vars.BASE_URL}')
  assert.equal(bareVar.caret, '${vars.BASE_URL}'.length)

  const barePrefixed = insertSuggestion('Bearer $tok', 11, {
    insertText: 'vars.API_TOKEN',
    hasArgs: false,
    keepOpen: false,
  }, 11)
  assert.equal(barePrefixed.text, 'Bearer ${vars.API_TOKEN}')
  assert.equal(barePrefixed.caret, 'Bearer ${vars.API_TOKEN}'.length)

  const bareWithArgs = insertSuggestion('$rand', 5, {
    insertText: 'random_int()',
    hasArgs: true,
    keepOpen: false,
  }, 5)
  assert.equal(bareWithArgs.text, '${random_int()}')
  assert.equal(bareWithArgs.caret, '${random_int('.length)

  const bareKeepOpen = insertSuggestion('$faker', 6, {
    insertText: 'faker.',
    hasArgs: false,
    keepOpen: true,
  }, 6)
  assert.equal(bareKeepOpen.text, '${faker.}')
  assert.equal(bareKeepOpen.caret, '${faker.'.length)
  assert.equal(bareKeepOpen.reopenSuggest, true)

  const bareBeforeBrace = insertSuggestion('$old}', 4, {
    insertText: 'vars.BASE_URL',
    hasArgs: false,
    keepOpen: false,
  }, 4)
  assert.equal(bareBeforeBrace.text, '${vars.BASE_URL}}')

  // autoCloseTemplateBrace edge cases
  assert.deepEqual(autoCloseTemplateBrace('$', '${', 2), { text: '${}', caret: 2 })
  assert.equal(autoCloseTemplateBrace('${}', '${', 2), null)
  assert.equal(autoCloseTemplateBrace('', '${', 2), null)
  assert.equal(autoCloseTemplateBrace('$}', '${}', 2), null)
})

test('buildVarSuggestions ranks scopes, filters namespaces case-insensitively, masks secrets, and caps at 40', () => {
  const ctx = makeContext()

  const rootItems = buildVarSuggestions('', ctx)
  assert.equal(rootItems[0]?.label, 'vars.BASE_URL')
  assert.equal(rootItems[1]?.label, 'vars.API_TOKEN')
  assert.equal(rootItems[1]?.isSecret, true)
  assert.equal(rootItems[2]?.label, 'vars.order_id')
  assert.equal(rootItems[3]?.label, 'vars.tenant_id')

  // Case-insensitive match on env key
  const tokItems = buildVarSuggestions('tok', ctx)
  assert.ok(tokItems.some((item) => item.label === 'vars.API_TOKEN'))

  // Namespace drill-downs: outbound_request hides request.*, mock_body exposes all 9
  assert.equal(buildVarSuggestions('request.', ctx).length, 0)
  const reqItems = buildVarSuggestions('request.', { ...ctx, scene: 'mock_body' })
  assert.equal(reqItems.length, 9)
  assert.ok(reqItems.some((item) => item.label === 'request.path_params'))

  const testFns = [
    ...SAMPLE_FUNCTIONS,
    { name: 'md5', category: 'encode', signature: 'md5(str)', returns: 'string', description: 'MD5' },
    { name: 'random_int', category: 'random', signature: 'random_int(min, max)', returns: 'number', description: '随机整数' },
    { name: 'http_get', category: 'http', signature: 'http_get(url, opts?)', returns: 'any', description: 'GET' },
  ]
  const matchCtx = { ...ctx, scene: 'match_condition' as const, functions: testFns }
  assert.equal(buildVarSuggestions('request.', matchCtx).length, 9)
  assert.ok(buildVarSuggestions('md', matchCtx).some((i) => i.label === 'md5'))
  assert.ok(!buildVarSuggestions('rand', matchCtx).some((i) => i.label === 'random_int'))
  assert.ok(!buildVarSuggestions('faker.', matchCtx).some((i) => i.label.startsWith('faker.')))
  assert.ok(!buildVarSuggestions('http_', matchCtx).some((i) => i.label === 'http_get'))

  const bankVarCtx = { ...ctx, scene: 'bank_var' as const, functions: testFns }
  assert.equal(buildVarSuggestions('request.', bankVarCtx).length, 0)
  assert.ok(!buildVarSuggestions('http_', bankVarCtx).some((i) => i.label === 'http_get'))
  assert.ok(buildVarSuggestions('rand', bankVarCtx).some((i) => i.label === 'random_int'))

  const apiStepCtx = { ...ctx, scene: 'api_step' as const, functions: testFns }
  assert.equal(buildVarSuggestions('request.', apiStepCtx).length, 9)
  assert.ok(!buildVarSuggestions('http_', apiStepCtx).some((i) => i.label === 'http_get'))

  const assertionCtx = { ...ctx, scene: 'assertion' as const, functions: testFns }
  assert.equal(buildVarSuggestions('request.', assertionCtx).length, 0)
  assert.ok(buildVarSuggestions('md', assertionCtx).some((i) => i.label === 'md5'))
  assert.ok(!buildVarSuggestions('rand', assertionCtx).some((i) => i.label === 'random_int'))
  assert.ok(!buildVarSuggestions('faker.', assertionCtx).some((i) => i.label.startsWith('faker.')))
  assert.ok(!buildVarSuggestions('http_', assertionCtx).some((i) => i.label === 'http_get'))

  const fakerItems = buildVarSuggestions('faker.id', ctx)
  assert.equal(fakerItems.length, 1)
  assert.equal(fakerItems[0]?.label, 'faker.id_card_cn')

  const globalItems = buildVarSuggestions('vars.global.', ctx)
  assert.equal(globalItems.length, 2)
  assert.ok(globalItems.every((item) => item.label.startsWith('vars.global.')))

  const ifaceItems = buildVarSuggestions('vars.interface.', ctx)
  assert.equal(ifaceItems.length, 1)
  assert.equal(ifaceItems[0]?.label, 'vars.interface.order_id')

  const mockRoot = buildVarSuggestions('', makeContext({ mode: 'mock' }))
  assert.equal(mockRoot[0]?.label, 'vars.global.tenant_id')
  assert.equal(mockRoot[2]?.label, 'vars.interface.order_id')

  // Cap at 40 items
  const manyFunctions = Array.from({ length: 60 }, (_, idx) => ({
    name: `fn_${idx}`,
    category: 'utils',
    signature: `fn_${idx}()`,
    returns: 'any',
    description: 'test',
    description_en: 'test',
    example: `\${fn_${idx}()}`,
  }))
  const capped = buildVarSuggestions('', makeContext({ functions: manyFunctions }))
  assert.equal(capped.length, 40)

  // Secret hover preview never exposes plaintext
  const secretPreview = resolveVarPreview('vars.API_TOKEN', ctx)
  assert.equal(secretPreview.isSecret, true)
  assert.equal(secretPreview.value, null)

  // Static header preset fallback
  const presets = resolveStaticSuggestions('json', ['application/json', 'text/plain'])
  assert.equal(presets[0]?.label, 'application/json')
  assert.equal(presets[0]?.isPreset, true)
})

test('collectWorkspaceVarCatalog resolves active env fallback and merges keychain key names only', () => {
  const project: SimMockProjectEnvelope = {
    format: 'simmock-project',
    exported_at: '2026-12-22T00:00:00Z',
    project: {
      code: 'demo',
      name: 'Demo',
      description: '',
      faker_locale: 'zh_CN',
      base_path: '',
      default_port: 9000,
      global_headers: {},
      upstream_proxy: null,
    },
    directories: [],
    environments: [
      {
        slug: 'dev',
        name: 'Dev',
        scope: 'local',
        is_default: false,
        variables: [{ key: 'HOST', default_value: 'http://dev.local', is_secret: false, secret_ref: null }],
      },
      {
        slug: 'prod',
        name: 'Prod',
        scope: 'local',
        is_default: true,
        variables: [
          { key: 'HOST', default_value: 'http://prod.local', is_secret: false, secret_ref: null },
          { key: 'SECRET_TOKEN', default_value: 'SHOULD_NOT_APPEAR', is_secret: true, secret_ref: 'env/prod/SECRET_TOKEN' },
        ],
      },
    ],
    apis: [],
    bank: {
      datasources: [],
      variables: [
        {
          key: 'g_key',
          name: 'tenant',
          scope: 'global',
          api_key: null,
          value: 'acme',
          is_secret: false,
          source: 'manual',
        },
      ],
      operations: [],
    },
    scenarios: [],
    load_plans: [],
    assets_manifest: [],
  }

  const catalog = collectWorkspaceVarCatalog(
    project,
    null,
    { 'env/prod': ['KEYCHAIN_ONLY'], bank: ['BANK_SECRET'] },
    ['extracted_id'],
  )
  assert.equal(catalog.activeEnvSlug, 'prod')
  assert.equal(catalog.envVars.find((v) => v.key === 'HOST')?.valuePreview, 'http://prod.local')
  assert.equal(catalog.envVars.find((v) => v.key === 'SECRET_TOKEN')?.valuePreview, null)
  assert.equal(catalog.envVars.find((v) => v.key === 'SECRET_TOKEN')?.isSecret, true)
  assert.equal(catalog.envVars.find((v) => v.key === 'KEYCHAIN_ONLY')?.isSecret, true)
  assert.equal(catalog.globalVars.find((v) => v.name === 'BANK_SECRET')?.isSecret, true)
  assert.equal(catalog.interfaceVars[0]?.name, 'extracted_id')

  const empty = collectWorkspaceVarCatalog(null, null, {})
  assert.equal(empty.envVars.length, 0)
  assert.equal(empty.globalVars.length, 0)
})

test('browser demo transport serves template function catalog and Monaco provider completes faker. and vars.', async () => {
  resetTemplateFunctionCatalogCache()
  const demoClient = new HostClient(createBrowserDemoTransport())
  const catalog = await loadTemplateFunctionCatalog(demoClient)
  assert.ok(catalog.length >= 20)
  assert.ok(catalog.some((f) => f.name === 'uuid'))
  assert.ok(catalog.some((f) => f.name === 'faker.id_card_cn'))

  setLocale('zh-CN')
  disposeTplCompletion()
  let providerObj: {
    provideCompletionItems: (
      model: { getLineContent: (n: number) => string },
      pos: { lineNumber: number; column: number },
    ) => Promise<{
      suggestions: Array<{
        label: string
        insertText: string
        filterText?: string
        sortText?: string
        insertTextRules?: number
        range?: { startColumn: number; endColumn: number }
      }>
    }>
  } | null = null

  class FakeRange {
    startLineNumber: number
    startColumn: number
    endLineNumber: number
    endColumn: number
    constructor(a: number, b: number, c: number, d: number) {
      this.startLineNumber = a
      this.startColumn = b
      this.endLineNumber = c
      this.endColumn = d
    }
  }

  const registeredLangs: string[] = []
  const fakeMonaco = {
    Range: FakeRange,
    languages: {
      CompletionItemKind: { Function: 1, Field: 2, Variable: 3, Keyword: 17 },
      CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
      registerCompletionItemProvider(lang: string, p: typeof providerObj) {
        registeredLangs.push(lang)
        providerObj = p
        return { dispose() {} }
      },
      registerHoverProvider() {
        return { dispose() {} }
      },
    },
  } as unknown as Parameters<typeof registerTplCompletion>[0]

  registerTplCompletion(fakeMonaco, { loadFunctions: async () => SAMPLE_FUNCTIONS })
  assert.deepEqual(registeredLangs, [...TEMPLATE_COMPLETION_LANGUAGES])
  assert.equal(registeredLangs[registeredLangs.length - 1], LANG_ID)
  setCompletionEnvVars([{ key: 'API_TOKEN', envName: 'Local', isSecret: true }])
  setCompletionWorkspaceVars([{ name: 'tenant', description: 'Tenant' }])
  setCompletionCaptureVars(['order_id'])

  assert.ok(providerObj)
  // Root `${` immediately surfaces env/global/interface vars, namespaces, builtins, and faker methods
  const rootRes = await providerObj.provideCompletionItems(
    { getLineContent: () => '{"auth":"${"}' },
    { lineNumber: 1, column: 12 },
  )
  assert.ok(rootRes.suggestions.some((s) => s.label === 'vars.API_TOKEN'))
  assert.ok(rootRes.suggestions.some((s) => s.label === 'vars.tenant'))
  // Unified Desktop engine consistently emits flat vars.<name> at root `${` (matching VarInput);
  // namespaced `vars.interface.order_id` is exposed under `${vars.` and `${vars.interface.`.
  assert.ok(rootRes.suggestions.some((s) => s.label === 'vars.order_id'))
  assert.ok(rootRes.suggestions.some((s) => s.label === 'vars.'))
  assert.ok(rootRes.suggestions.some((s) => s.label === 'request.'))
  assert.ok(rootRes.suggestions.some((s) => s.label === 'faker.'))
  assert.ok(rootRes.suggestions.some((s) => s.label === 'uuid'))
  // Faker methods are grouped under faker.* / faker_<locale>.* rather than flattened at root `${`
  assert.equal(rootRes.suggestions.some((s) => s.label === 'faker.id_card_cn'), false)
  assert.ok(rootRes.suggestions.some((s) => s.label === 'faker_ja.'))

  // Without trailing dot (`${vars`), engine returns full vars.* paths replacing the entire `vars` fragment
  const varsNoDot = await providerObj.provideCompletionItems(
    { getLineContent: () => '{"auth":"${vars"}' },
    { lineNumber: 1, column: 16 },
  )
  assert.equal(varsNoDot.suggestions.find((s) => s.label === 'vars.API_TOKEN')?.insertText, 'vars.API_TOKEN')
  assert.equal(varsNoDot.suggestions.find((s) => s.label === 'vars.tenant')?.insertText, 'vars.tenant')

  const fakerRes = await providerObj.provideCompletionItems(
    { getLineContent: () => '{"id":"${faker.id"}' },
    { lineNumber: 1, column: 18 },
  )
  assert.equal(fakerRes.suggestions.length, 1)
  assert.equal(fakerRes.suggestions[0]?.label, 'faker.id_card_cn')
  assert.equal(fakerRes.suggestions[0]?.filterText, 'faker.id_card_cn')
  assert.equal(fakerRes.suggestions[0]?.insertText, 'faker.id_card_cn($0)')

  const varsRes = await providerObj.provideCompletionItems(
    { getLineContent: () => '{"auth":"${vars.}' },
    { lineNumber: 1, column: 17 },
  )
  assert.equal(varsRes.suggestions.find((s) => s.label === 'vars.API_TOKEN')?.insertText, 'vars.API_TOKEN')
  assert.equal(varsRes.suggestions.find((s) => s.label === 'vars.tenant')?.insertText, 'vars.tenant')
  assert.ok(varsRes.suggestions.some((s) => s.label === 'vars.global.'))
  assert.ok(varsRes.suggestions.some((s) => s.label === 'vars.interface.'))

  // Bare $ in JSON key position returns ONLY the 6 SimMock directive keywords ($if / $raw / ...)
  const keyBare = await providerObj.provideCompletionItems(
    { getLineContent: () => '"$": "${x}"' },
    { lineNumber: 1, column: 3 },
  )
  const ifItem = keyBare.suggestions.find((s) => s.label === '$if')
  assert.equal(ifItem?.insertText, '$if')
  assert.equal(ifItem?.sortText, '00_$if')
  assert.deepEqual(
    ifItem?.range ? { s: ifItem.range.startColumn, e: ifItem.range.endColumn } : null,
    { s: 2, e: 3 },
  )
  assert.equal(keyBare.suggestions.some((s) => s.label === '$default'), true)
  assert.equal(keyBare.suggestions.length, 7)
  assert.equal(keyBare.suggestions.some((s) => s.label === 'vars.API_TOKEN'), false)

  // Bare $ in JSON value position wraps variables/functions (with default args snippet) and excludes directives
  const valBare = await providerObj.provideCompletionItems(
    { getLineContent: () => '{"id":"$"}' },
    { lineNumber: 1, column: 9 },
  )
  assert.equal(valBare.suggestions.some((s) => s.label === '$if'), false)
  assert.equal(
    valBare.suggestions.find((s) => s.label === 'random_int')?.insertText,
    '\\${random_int(${1:1, 100})}',
  )
  assert.equal(
    valBare.suggestions.find((s) => s.label === 'random_int')?.insertTextRules,
    4,
  )

  // Drill-down on bare $vars., $faker., and $request.
  const bareVars = await providerObj.provideCompletionItems(
    { getLineContent: () => '{"a":"$vars."}' },
    { lineNumber: 1, column: 13 },
  )
  assert.equal(bareVars.suggestions.find((s) => s.label === 'vars.API_TOKEN')?.insertText, '${vars.API_TOKEN}')
  assert.equal(bareVars.suggestions.find((s) => s.label === 'vars.global.')?.insertText, '\\${vars.global.$0}')

  const bareFaker = await providerObj.provideCompletionItems(
    { getLineContent: () => '{"a":"$faker.id"}' },
    { lineNumber: 1, column: 16 },
  )
  assert.equal(bareFaker.suggestions[0]?.insertText, '\\${faker.id_card_cn($0)}')

  const bareReq = await providerObj.provideCompletionItems(
    { getLineContent: () => '{"a":"$request."}' },
    { lineNumber: 1, column: 16 },
  )
  assert.equal(bareReq.suggestions.find((s) => s.label === 'method')?.insertText, '${request.method}')

  // Guardrails against false positives
  for (const [line, col] of [
    ['"$$"', 4],
    ['"$$foo"', 7],
    ['"$100"', 6],
    ['"$ "', 4],
    ['"hello"', 7],
  ] as const) {
    const emptyRes = await providerObj.provideCompletionItems(
      { getLineContent: () => line },
      { lineNumber: 1, column: col },
    )
    assert.equal(emptyRes.suggestions.length, 0, `Expected no completions for ${line}`)
  }

  const monacoSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'components', 'MonacoTemplateEditor.vue'),
    'utf8',
  )
  assert.ok(monacoSrc.includes('setMonarchTokensProvider'))
  assert.ok(monacoSrc.includes('<VarTextArea'))

  disposeTplCompletion()
  resetTemplateFunctionCatalogCache()
})

test('header key/value presets work and zero native <datalist> remain in components', () => {
  // Exact match suppresses redundant 1-item dropdown
  assert.deepEqual(resolveStaticSuggestions('application/json', ['application/json']), [])

  // Typing "las" ranks Last-Event-ID and Last-Modified at the top
  const lasMatches = resolveStaticSuggestions('las', COMMON_HEADER_NAMES)
  assert.ok(lasMatches.length >= 2)
  assert.ok(lasMatches[0]?.label.toLowerCase().startsWith('las'))
  assert.ok(lasMatches.some((item) => item.label === 'Last-Event-ID'))
  assert.ok(lasMatches.some((item) => item.label === 'Last-Modified'))

  // Key-specific header value recommendations
  assert.ok(getHeaderValueSuggestions('Content-Type').includes('application/json'))
  assert.ok(getHeaderValueSuggestions('cache-control').includes('no-cache'))
  assert.ok(getHeaderValueSuggestions('Connection').includes('keep-alive'))
  assert.ok(getHeaderValueSuggestions('Authorization').includes('Bearer ${vars.API_TOKEN}'))
  assert.deepEqual(getHeaderValueSuggestions('X-Unknown-Custom-Header'), [])

  // Ensure WKWebView-broken native <datalist> is completely removed from Vue components
  const componentsDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'src',
    'components',
  )
  const walkVue = (dir: string): string[] => {
    const out: string[] = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...walkVue(full))
      else if (entry.name.endsWith('.vue')) out.push(full)
    }
    return out
  }
  for (const file of walkVue(componentsDir)) {
    const src = fs.readFileSync(file, 'utf8')
    assert.equal(
      /<datalist\b/i.test(src),
      false,
      `Forbidden native <datalist> found in ${path.relative(componentsDir, file)}`,
    )
  }
})

test('registerTplCompletion disposes stale global HMR disposables before re-registering', () => {
  disposeTplCompletion()
  const key = Symbol.for('simmock.desktop.tplCompletionDisposables')
  const root = globalThis as Record<PropertyKey, unknown>

  const activeCompletion = new Map<string, number>()
  const activeHover = new Map<string, number>()
  let staleCompletionDisposed = 0
  let staleHoverDisposed = 0

  const staleCompletion = TEMPLATE_COMPLETION_LANGUAGES.map((lang) => {
    activeCompletion.set(lang, (activeCompletion.get(lang) ?? 0) + 1)
    return {
      dispose() {
        staleCompletionDisposed += 1
        activeCompletion.set(lang, (activeCompletion.get(lang) ?? 0) - 1)
      },
    }
  })
  const staleHover = TEMPLATE_COMPLETION_LANGUAGES.map((lang) => {
    activeHover.set(lang, (activeHover.get(lang) ?? 0) + 1)
    return {
      dispose() {
        staleHoverDisposed += 1
        activeHover.set(lang, (activeHover.get(lang) ?? 0) - 1)
      },
    }
  })
  root[key] = { completion: staleCompletion, hover: staleHover }

  const fakeMonaco = {
    languages: {
      CompletionItemKind: {
        Variable: 4,
        Function: 1,
        Field: 3,
        Keyword: 17,
      },
      CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
      registerCompletionItemProvider(lang: string) {
        activeCompletion.set(lang, (activeCompletion.get(lang) ?? 0) + 1)
        return {
          dispose() {
            activeCompletion.set(lang, (activeCompletion.get(lang) ?? 0) - 1)
          },
        }
      },
      registerHoverProvider(lang: string) {
        activeHover.set(lang, (activeHover.get(lang) ?? 0) + 1)
        return {
          dispose() {
            activeHover.set(lang, (activeHover.get(lang) ?? 0) - 1)
          },
        }
      },
    },
    Range: class {
      startLineNumber: number
      startColumn: number
      endLineNumber: number
      endColumn: number
      constructor(
        startLineNumber: number,
        startColumn: number,
        endLineNumber: number,
        endColumn: number,
      ) {
        this.startLineNumber = startLineNumber
        this.startColumn = startColumn
        this.endLineNumber = endLineNumber
        this.endColumn = endColumn
      }
    },
  } as unknown as Parameters<typeof registerTplCompletion>[0]

  registerTplCompletion(fakeMonaco, { loadFunctions: async () => [] })
  assert.equal(staleCompletionDisposed, TEMPLATE_COMPLETION_LANGUAGES.length)
  assert.equal(staleHoverDisposed, TEMPLATE_COMPLETION_LANGUAGES.length)
  for (const lang of TEMPLATE_COMPLETION_LANGUAGES) {
    assert.equal(activeCompletion.get(lang), 1, `Expected 1 active completion provider for ${lang}`)
    assert.equal(activeHover.get(lang), 1, `Expected 1 active hover provider for ${lang}`)
  }

  disposeTplCompletion()
  const slot = root[key] as { completion: unknown[]; hover: unknown[] }
  assert.equal(slot.completion.length, 0)
  assert.equal(slot.hover.length, 0)
  for (const lang of TEMPLATE_COMPLETION_LANGUAGES) {
    assert.equal(activeCompletion.get(lang), 0, `Expected 0 active completion providers for ${lang}`)
    assert.equal(activeHover.get(lang), 0, `Expected 0 active hover providers for ${lang}`)
  }
})

test('focus protection contracts hold in VarSuggestPopup, VarInput, VarTextArea, and MockRulesEditor', () => {
  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
  const popupSrc = fs.readFileSync(path.join(srcDir, 'components', 'common', 'VarSuggestPopup.vue'), 'utf8')
  const inputSrc = fs.readFileSync(path.join(srcDir, 'components', 'common', 'VarInput.vue'), 'utf8')
  const textareaSrc = fs.readFileSync(path.join(srcDir, 'components', 'common', 'VarTextArea.vue'), 'utf8')
  const mockRulesSrc = fs.readFileSync(path.join(srcDir, 'components', 'api', 'MockRulesEditor.vue'), 'utf8')

  assert.ok(popupSrc.includes('@mousedown="handlePopupMousedown"'))
  assert.ok(popupSrc.includes("emit('scrollbar-mousedown')"))
  assert.ok(popupSrc.includes('@mousedown.prevent.stop="emit(\'pick\', idx)"'))
  assert.ok(popupSrc.includes('@click.prevent.stop'))

  for (const [name, src] of [
    ['VarInput.vue', inputSrc],
    ['VarTextArea.vue', textareaSrc],
  ] as const) {
    assert.ok(src.includes('let isComposing = false'), `${name} should track IME composition`)
    assert.ok(src.includes('@compositionstart="handleCompositionStart"'), `${name} should bind compositionstart`)
    assert.ok(src.includes('@compositionend="handleCompositionEnd"'), `${name} should bind compositionend`)
    assert.ok(src.includes('@scrollbar-mousedown="handlePopupScrollbarMousedown"'), `${name} should handle scrollbar drag`)
    assert.ok(src.includes('clearBlurTimer()'), `${name} should clear blurTimer before focus restore`)
    assert.ok(src.includes('@click.stop.prevent'), `${name} should prevent {x} trigger click bubbling to <label>`)
  }

  assert.ok(mockRulesSrc.includes('reconcileHeaderKvRows'))
  assert.ok(mockRulesSrc.includes('headersRecordFromKvRows'))
})

test('placeSuggestDetailCard, desktop VarSuggestPopup detail card, and unified Monaco suggest skin', () => {
  const rightPlaced = placeSuggestDetailCard(
    { left: 100, top: 120, width: 320, height: 268 },
    { width: 288, height: 140 },
    { width: 1280, height: 720 },
  )
  assert.equal(rightPlaced.placement, 'right')
  assert.equal(rightPlaced.left, 426)

  const leftPlaced = placeSuggestDetailCard(
    { left: 900, top: 120, width: 320, height: 268 },
    { width: 288, height: 140 },
    { width: 1280, height: 720 },
  )
  assert.equal(leftPlaced.placement, 'left')
  assert.equal(leftPlaced.left, 606)

  const narrowBottom = placeSuggestDetailCard(
    { left: 40, top: 40, width: 320, height: 200 },
    { width: 288, height: 140 },
    { width: 420, height: 640 },
  )
  assert.equal(narrowBottom.placement, 'bottom')
  assert.ok(narrowBottom.left >= 8 && narrowBottom.left + narrowBottom.width <= 420 - 8)

  const narrowTop = placeSuggestDetailCard(
    { left: 40, top: 360, width: 320, height: 220 },
    { width: 288, height: 140 },
    { width: 420, height: 600 },
  )
  assert.equal(narrowTop.placement, 'top')
  assert.ok(narrowTop.left >= 8 && narrowTop.left + narrowTop.width <= 420 - 8)

  const clampedBottom = placeSuggestDetailCard(
    { left: 100, top: 620, width: 320, height: 200 },
    { width: 288, height: 140 },
    { width: 1280, height: 720 },
  )
  assert.ok(clampedBottom.top >= 8 && clampedBottom.top + 140 <= 720 - 8)
  assert.equal(clampedBottom.top, 572)

  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
  const popupSrc = fs.readFileSync(path.join(srcDir, 'components', 'common', 'VarSuggestPopup.vue'), 'utf8')
  const editorSrc = fs.readFileSync(path.join(srcDir, 'components', 'MonacoTemplateEditor.vue'), 'utf8')
  const cssSrc = fs.readFileSync(path.join(srcDir, 'styles', 'workbench.css'), 'utf8')

  assert.ok(popupSrc.includes('sm-var-suggest-detail-card'))
  assert.ok(popupSrc.includes('sm-var-suggest-info-btn'))
  assert.ok(popupSrc.includes('sm-var-suggest-footer-toggle'))
  assert.ok(popupSrc.includes('@mousedown.stop.prevent'))
  assert.equal(popupSrc.includes('<button\n          v-for="(item, idx) in items"'), false)
  assert.match(popupSrc, /role="option"[\s\S]*?<button[^>]*class="sm-var-suggest-info-btn"/)

  assert.ok(editorSrc.includes('editorSuggestWidget.focusHighlightForeground'))
  assert.match(editorSrc, /showStatusBar:\s*true/)
  assert.ok(cssSrc.includes('body .monaco-editor .suggest-widget'))
  assert.ok(cssSrc.includes('body .monaco-editor .suggest-details'))
})

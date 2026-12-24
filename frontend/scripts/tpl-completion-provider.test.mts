import assert from 'node:assert/strict'
import test from 'node:test'

import { setLocale } from '../src/i18n/index.ts'
import {
  TEMPLATE_COMPLETION_LANGUAGES,
  disposeTplCompletion,
  registerTplCompletion,
  setCompletionCaptureVars,
  setCompletionEnvVars,
  setCompletionWorkspaceVars,
} from '../src/utils/tplCompletionProvider.ts'

const FUNCTIONS = [
  {
    name: 'random_int',
    category: 'random',
    signature: 'random_int(min, max)',
    returns: 'any',
    description: '生成随机整数',
    description_en: 'Generate random integer',
    example: '${random_int(min, max)}',
    default_args: '1, 100',
  },
  {
    name: 'faker.name',
    category: 'faker',
    signature: 'faker.name()',
    returns: 'str',
    description: '随机姓名',
    description_en: 'Random full name',
    example: '${faker.name()}',
    cn_only: false,
  },
  {
    name: 'faker.id_card_cn',
    category: 'faker',
    signature: 'faker.id_card_cn()',
    returns: 'str',
    description: '中国身份证号（仅 zh_CN 语种）',
    description_en: 'China ID card (zh_CN only)',
    example: '${faker.id_card_cn()}',
    cn_only: true,
  },
]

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

function setupProvider() {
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
        detail?: string
        range?: { startColumn: number; endColumn: number }
      }>
    }>
  } | null = null

  const fakeMonaco = {
    Range: FakeRange,
    languages: {
      CompletionItemKind: { Function: 1, Field: 2, Variable: 3, Keyword: 17, Value: 12 },
      CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
      registerCompletionItemProvider(_lang: string, p: typeof providerObj) {
        providerObj = p
        return { dispose() {} }
      },
      registerHoverProvider() {
        return { dispose() {} }
      },
    },
  } as unknown as Parameters<typeof registerTplCompletion>[0]

  registerTplCompletion(fakeMonaco, { loadFunctions: async () => FUNCTIONS })
  setCompletionEnvVars([{ key: 'HOST', envName: 'Local', isSecret: false }])
  setCompletionWorkspaceVars([{ name: 'secret_tok', isSecret: true }])
  setCompletionCaptureVars(['order_id'])
  assert.ok(providerObj)
  return providerObj
}

test('Desktop Monaco provider completes faker.*, alias prefixes, request.*, vars.*, bare $, and directive keys', async () => {
  const provider = setupProvider()
  assert.equal(TEMPLATE_COMPLETION_LANGUAGES.length, 7)

  const ask = async (line: string, column = line.length + 1) =>
    provider.provideCompletionItems({ getLineContent: () => line }, { lineNumber: 1, column })

  // 1) ${faker.} must keep `faker.` prefix in filterText and cover entire `faker.` range
  const fakerRes = await ask('${faker.')
  const nameItem = fakerRes.suggestions.find((s) => s.label === 'faker.name')
  const idItem = fakerRes.suggestions.find((s) => s.label === 'faker.id_card_cn')
  assert.ok(nameItem)
  assert.ok(idItem)
  assert.equal(nameItem.filterText, 'faker.name')
  assert.equal(nameItem.insertText, 'faker.name($0)')
  assert.deepEqual(
    { s: nameItem.range?.startColumn, e: nameItem.range?.endColumn },
    { s: 3, e: 9 },
  )

  // 2) Alias correction across common country prefixes + cn_only filtering
  const aliasCases: Array<[string, string, boolean]> = [
    ['faker_jp.', 'faker_ja.', false],
    ['faker_cn.', 'faker_zh.', true],
    ['faker_us.', 'faker_en_us.', false],
    ['faker_kr.', 'faker_ko.', false],
    ['faker_tw.', 'faker_zh_tw.', false],
    ['faker_uk.', 'faker_en_gb.', false],
    ['faker_br.', 'faker_pt.', false],
  ]
  for (const [typed, canonical, allowCnOnly] of aliasCases) {
    const res = await ask(`\${${typed}`)
    const hit = res.suggestions.find((s) => s.label === `${canonical}name`)
    assert.ok(hit, `Expected ${typed} to resolve to ${canonical}name`)
    assert.equal(hit.filterText, `${typed}name`)
    assert.equal(hit.insertText, `${canonical}name($0)`)
    assert.equal(
      res.suggestions.some((s) => s.label === `${canonical}id_card_cn`),
      allowCnOnly,
    )
  }

  // 3) ${request.} filterText must start with `request.`
  const reqRes = await ask('${request.')
  assert.equal(reqRes.suggestions.length, 9)
  assert.ok(reqRes.suggestions.every((s) => String(s.filterText).startsWith('request.')))

  // 4) Secret var stays masked in suggestions
  const rootRes = await ask('${')
  const secretHit = rootRes.suggestions.find((s) => s.label === 'vars.secret_tok')
  assert.ok(secretHit)
  assert.ok(String(secretHit.detail).includes('脱敏'))

  // 5) JSON directive key position returns ONLY the 7 legal directives (including $default)
  const directiveRes = await ask('"$": "${x}"', 3)
  assert.equal(directiveRes.suggestions.length, 7)
  assert.ok(directiveRes.suggestions.some((s) => s.label === '$default'))
  assert.ok(directiveRes.suggestions.every((s) => s.label.startsWith('$')))

  // 6) Bare $faker_jp. and ${random_int} default_args snippet
  const bareJp = await ask('$faker_jp.')
  const jpHit = bareJp.suggestions.find((s) => s.label === 'faker_ja.name')
  assert.equal(jpHit?.filterText, '$faker_jp.name')
  assert.equal(jpHit?.insertText, '\\${faker_ja.name($0)}')

  const randRes = await ask('${rand')
  const randHit = randRes.suggestions.find((s) => s.label === 'random_int')
  assert.equal(randHit?.insertText, 'random_int(${1:1, 100})')
  assert.equal(randHit?.insertTextRules, 4)

  // 7) Dynamic `${vars.global.beta` uses strict startsWith (no substring match)
  const memberRes = await ask('${vars.global.ret')
  assert.equal(memberRes.suggestions.length, 0)

  disposeTplCompletion()
})

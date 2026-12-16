import assert from 'node:assert/strict'
import test from 'node:test'

import { prettyJsonLossless } from '../src/utils/jsonPretty.ts'
import { formatDurationMs } from '../src/utils/durationFormat.ts'
import { formatCodeText, isBareNumber } from '../src/utils/codeFormat.ts'
import {
  applyQueryRows,
  countEnabledHeaders,
  deriveBodyFormat,
  mergeQueryRows,
  queryPairsFromUrl,
  setContentTypeHeader,
} from '../src/utils/httpBodyFormat.ts'
import {
  countEnabledConds,
  localizedOperatorOptions,
  operatorLabel,
  resolveOperatorOptions,
  showsCaseToggle,
  showsRegexTest,
  showsValueInput,
} from '../src/utils/matchOps.ts'
import { matchRuleLabel } from '../src/utils/matchRuleLabel.ts'
import { filterMarkersForDisplay, isRenderOutputValidJson } from '../src/utils/previewMarkers.ts'
import {
  deriveSubstringRegex,
  renderedToSourceOffsets,
  synthRegexFromSelection,
  toJsonPath,
  verifyDerived,
} from '../src/utils/pickRule.ts'
import { fnDescriptionOf, fnNameOf, fnSignatureOf } from '../src/utils/fnText.ts'
import {
  buildGlobalVarSeeds,
  matchVarsPrefix,
  memberExprAt,
  typedReplaceRange,
} from '../src/utils/tplCompletion.ts'
import {
  LANG_ID,
  disposeTplCompletion,
  registerTplCompletion,
  setCompletionCaptureVars,
  setCompletionWorkspaceVars,
} from '../src/utils/tplCompletionProvider.ts'
import { setLocale } from '../src/i18n/index.ts'

test('jsonPretty preserves 22-digit precision integers without scientific notation', () => {
  const raw = '{"id":1231123123123123123123,"empty":{ },"name":"sim"}'
  const formatted = prettyJsonLossless(raw)
  assert.ok(formatted.includes('1231123123123123123123'))
  assert.ok(formatted.includes('{}'))
  assert.equal(isBareNumber('1231123123123123123123'), true)
  assert.equal(isBareNumber('{"a":1}'), false)
})

test('formatCodeText formats valid JSON losslessly and degrades gracefully on template placeholders', () => {
  const resValid = formatCodeText('{"k":1234567890123456789012}', 'json', {
    prettyJson: prettyJsonLossless,
    formatXml: (s) => s.trim(),
    formatSql: (s) => ({ ok: true, text: s.trim() }),
  })
  assert.equal(resValid.level, 'success')
  assert.ok(resValid.text.includes('1234567890123456789012'))

  const resTpl = formatCodeText('  {"id": ${faker.uuid()}}  ', 'json', {
    prettyJson: prettyJsonLossless,
    formatXml: (s) => s.trim(),
    formatSql: (s) => ({ ok: true, text: s.trim() }),
  })
  assert.equal(resTpl.level, 'success')
  assert.equal(resTpl.text, '{"id": ${faker.uuid()}}')
})

test('httpBodyFormat syncs URL query pairs cleanly and sets Content-Type without corrupting invalid JSON', () => {
  const pairs = queryPairsFromUrl('/mock/users?tag=a&tag=b&q=hello+world')
  assert.deepEqual(pairs, [
    { key: 'tag', value: 'a' },
    { key: 'tag', value: 'b' },
    { key: 'q', value: 'hello world' },
  ])
  const merged = mergeQueryRows(
    [{ key: 'tag', value: 'a', enabled: false }],
    pairs,
  )
  assert.equal(merged[0].enabled, false)
  assert.equal(merged[1].enabled, true)
  assert.equal(applyQueryRows('/mock/users#top', merged), '/mock/users?tag=b&q=hello%20world#top')

  assert.equal(setContentTypeHeader('{broken', 'application/json').ok, false)
  assert.equal(countEnabledHeaders({ A: '1', B: { value: '2', enabled: false } }), 1)
  assert.deepEqual(deriveBodyFormat({ http_body_format: null, http_headers: { 'content-type': 'application/xml' } }), {
    format: 'raw',
    rawType: 'xml',
  })
})

test('matchOps, matchRuleLabel, and pickRule enforce domain invariants', () => {
  setLocale('zh-CN')
  const ops = localizedOperatorOptions()
  assert.equal(ops.length, 7)
  assert.equal(showsValueInput('exists'), false)
  assert.equal(showsCaseToggle('absent'), false)
  assert.equal(showsCaseToggle('matches'), true)
  assert.equal(showsRegexTest('matches'), true)
  assert.equal(showsRegexTest('equalTo'), false)
  assert.equal(resolveOperatorOptions(ops, 'customOp').length, 8)
  assert.equal(operatorLabel('equalTo'), ops[0].label)
  assert.equal(countEnabledConds([{ _key: '1', key: 'x', operator: 'equalTo', value: '1', enabled: false }]), 0)

  assert.ok(matchRuleLabel('exact').length > 0)
  assert.equal(matchRuleLabel('constructor'), 'constructor')

  assert.equal(toJsonPath([{ seg: 'rows', isArr: false }, { seg: '0', isArr: true }, { seg: 'a.b', isArr: false }]), "$.rows[0]['a.b']")
  const offsets = renderedToSourceOffsets('"a\\nb"', 'a\nb')
  assert.equal(offsets.length, '"a\\nb"'.length)
  assert.equal(synthRegexFromSelection('"id": "u-1"').shape, 'pair')
  const derived = deriveSubstringRegex('Bearer tok12345 ok', 7, 'tok12345', 'shape')
  assert.ok(derived)
  assert.equal(verifyDerived('Bearer tok12345 ok', derived).ok, true)
})

test('previewMarkers suppresses false json_parse_error only when rendered preview is valid JSON', () => {
  assert.equal(isRenderOutputValidJson('{"ok":true}'), true)
  assert.equal(isRenderOutputValidJson('not-json'), false)
  const kept = filterMarkersForDisplay(
    [
      { severity: 'error', message: 'bad json', code: 'json_parse_error' },
      { severity: 'error', message: 'orphan', code: 'orphan_branch_key' },
    ],
    { ok: true, output: '{"x": 1}' },
    'json',
  )
  assert.equal(kept.length, 1)
  assert.equal(kept[0].code, 'orphan_branch_key')
})

test('fnText, tplCompletion, and tplCompletionProvider generate desktop template completions', async () => {
  setLocale('en-US')
  const fnMeta = {
    name: '随机姓名',
    name_en: 'faker_name',
    category: 'faker',
    signature: '随机姓名()',
    signature_en: 'faker_name()',
    returns: 'str',
    description: '生成姓名',
    description_en: 'Generate a random name',
    example: '${随机姓名()}',
  }
  assert.equal(fnNameOf(fnMeta), 'faker_name')
  assert.equal(fnSignatureOf(fnMeta), 'faker_name()')
  assert.equal(fnDescriptionOf(fnMeta), 'Generate a random name')

  assert.deepEqual(matchVarsPrefix('vars.global.tok'), { level: 'members', ns: 'global', typed: 'tok' })
  assert.equal(memberExprAt('faker.city'), 'faker.city')
  assert.deepEqual(typedReplaceRange(2, 15, 'tok'), {
    startLineNumber: 2,
    startColumn: 12,
    endLineNumber: 2,
    endColumn: 15,
  })
  const seeds = buildGlobalVarSeeds([{ name: 'api_token', description: 'Token' }], 'api')
  assert.equal(seeds.length, 1)

  disposeTplCompletion()
  let registeredLang = ''
  let providerObj: any = null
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
  const fakeMonaco = {
    Range: FakeRange,
    languages: {
      CompletionItemKind: { Function: 1, Field: 2, Variable: 3 },
      CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
      registerCompletionItemProvider(lang: string, p: unknown) {
        registeredLang = lang
        providerObj = p
        return { dispose() {} }
      },
      registerHoverProvider() {
        return { dispose() {} }
      },
    },
  } as unknown as Parameters<typeof registerTplCompletion>[0]

  const firstReg = registerTplCompletion(fakeMonaco, { loadFunctions: async () => [fnMeta] })
  assert.equal(firstReg, true)
  assert.equal(registeredLang, LANG_ID)
  setCompletionWorkspaceVars([{ name: 'base_token', description: 'Auth token' }])
  setCompletionCaptureVars(['user_id'])

  const result = await providerObj.provideCompletionItems(
    { getLineContent: () => '"token": "${vars.global.ba"' },
    { lineNumber: 1, column: 27 },
  )
  assert.equal(result.suggestions.length, 1)
  assert.equal(result.suggestions[0].label, 'base_token')
  disposeTplCompletion()
})

test('formatDurationMs formats sub-ms, ms, and second durations without IEEE-754 tails', () => {
  assert.equal(formatDurationMs(Number.NaN), '-')
  assert.equal(formatDurationMs(Number.POSITIVE_INFINITY), '-')
  assert.equal(formatDurationMs(Number.NEGATIVE_INFINITY), '-')
  assert.equal(formatDurationMs(-3.2), '0 ms')
  assert.equal(formatDurationMs(-0), '0 ms')
  assert.equal(formatDurationMs(0), '0 ms')
  assert.equal(formatDurationMs(0.0005), '<0.01 ms')
  assert.equal(formatDurationMs(0.0099), '<0.01 ms')
  assert.equal(formatDurationMs(0.01), '0.01 ms')
  assert.equal(formatDurationMs(0.1), '0.1 ms')
  assert.equal(formatDurationMs(1.0209590000000002), '1.02 ms')
  assert.equal(formatDurationMs(1.0000000000000002), '1 ms')
  assert.equal(formatDurationMs(1.5000000000000002), '1.5 ms')
  assert.equal(formatDurationMs(9.994), '9.99 ms')
  assert.equal(formatDurationMs(9.996), '10 ms')
  assert.equal(formatDurationMs(12), '12 ms')
  assert.equal(formatDurationMs(12.34), '12.3 ms')
  assert.equal(formatDurationMs(999.94), '999.9 ms')
  assert.equal(formatDurationMs(999.95), '1 s')
  assert.equal(formatDurationMs(1000), '1 s')
  assert.equal(formatDurationMs(1250), '1.25 s')
  assert.equal(formatDurationMs(12345.67), '12.35 s')
})

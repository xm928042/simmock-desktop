import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  computeSelectMenuPosition,
  estimateSelectMenuMinWidth,
  findEdgeEnabledIndex,
  findNextEnabledIndex,
  findSelectedIndex,
  findTypeaheadIndex,
  httpMethodTone,
  protocolTone,
  type SmSelectOption,
} from '../src/utils/selectMenu.ts'

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const componentsDir = path.join(frontendRoot, 'src', 'components')

function walkVueFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkVueFiles(full))
    } else if (entry.name.endsWith('.vue')) {
      out.push(full)
    }
  }
  return out
}

test('httpMethodTone and protocolTone map canonical badge tones', () => {
  assert.equal(httpMethodTone('GET'), 'get')
  assert.equal(httpMethodTone(' post '), 'post')
  assert.equal(httpMethodTone('PUT'), 'put')
  assert.equal(httpMethodTone('PATCH'), 'patch')
  assert.equal(httpMethodTone('DELETE'), 'delete')
  assert.equal(httpMethodTone('HEAD'), 'head')
  assert.equal(httpMethodTone('OPTIONS'), 'options')
  assert.equal(httpMethodTone('TRACE'), 'neutral')

  assert.equal(protocolTone('graphql'), 'graphql')
  assert.equal(protocolTone('SSE'), 'sse')
  assert.equal(protocolTone('websocket'), 'websocket')
  assert.equal(protocolTone('ws'), 'websocket')
  assert.equal(protocolTone('grpc'), 'grpc')
  assert.equal(protocolTone('http'), 'neutral')
})

test('findSelectedIndex, findNextEnabledIndex, and findEdgeEnabledIndex handle disabled and wraparound', () => {
  const opts: SmSelectOption[] = [
    { value: 'a', label: 'Alpha', disabled: true },
    { value: 'b', label: 'Beta' },
    { value: 'c', label: 'Gamma', disabled: true },
    { value: 'd', label: 'Delta' },
  ]

  assert.equal(findSelectedIndex(opts, 'b'), 1)
  assert.equal(findSelectedIndex(opts, 'missing'), -1)

  assert.equal(findNextEnabledIndex(opts, 1, 1), 3)
  assert.equal(findNextEnabledIndex(opts, 3, 1), 1)
  assert.equal(findNextEnabledIndex(opts, 1, -1), 3)
  assert.equal(findNextEnabledIndex(opts, 3, -1), 1)
  assert.equal(findNextEnabledIndex(opts, -1, 1), 1)
  assert.equal(findNextEnabledIndex(opts, -1, -1), 3)

  assert.equal(findEdgeEnabledIndex(opts, 'first'), 1)
  assert.equal(findEdgeEnabledIndex(opts, 'last'), 3)

  const allDisabled: SmSelectOption[] = [
    { value: 'x', label: 'X', disabled: true },
    { value: 'y', label: 'Y', disabled: true },
  ]
  assert.equal(findNextEnabledIndex(allDisabled, 0, 1), -1)
  assert.equal(findEdgeEnabledIndex(allDisabled, 'first'), -1)
  assert.equal(findEdgeEnabledIndex(allDisabled, 'last'), -1)
  assert.equal(findNextEnabledIndex([], 0, 1), -1)
})

test('findTypeaheadIndex performs case-insensitive prefix wraparound skipping disabled items', () => {
  const opts: SmSelectOption[] = [
    { value: 'get', label: 'GET' },
    { value: 'post', label: 'POST' },
    { value: 'put', label: 'PUT', disabled: true },
    { value: 'patch', label: 'PATCH' },
    { value: 'delete', label: 'DELETE' },
  ]

  assert.equal(findTypeaheadIndex(opts, 'p', 0), 1)
  assert.equal(findTypeaheadIndex(opts, 'p', 1), 3)
  assert.equal(findTypeaheadIndex(opts, 'p', 3), 1)
  assert.equal(findTypeaheadIndex(opts, 'pu', 0), -1)
  assert.equal(findTypeaheadIndex(opts, 'del', 2), 4)
  assert.equal(findTypeaheadIndex(opts, '   ', 0), -1)
})

test('computeSelectMenuPosition opens below, flips above near bottom, and clamps to viewport', () => {
  const below = computeSelectMenuPosition(
    { left: 100, top: 80, bottom: 110, width: 92 },
    { width: 1280, height: 800 },
    7,
    112,
  )
  assert.equal(below.placement, 'bottom')
  assert.equal(below.top, 114)
  assert.equal(below.left, 100)
  assert.equal(below.width, 112)

  const above = computeSelectMenuPosition(
    { left: 1200, top: 730, bottom: 760, width: 100 },
    { width: 1280, height: 800 },
    8,
    220,
  )
  assert.equal(above.placement, 'top')
  assert.equal(above.left, 1280 - 8 - 220)
  assert.ok(above.top >= 8 && above.top < 730)

  const narrow = computeSelectMenuPosition(
    { left: 20, top: 100, bottom: 130, width: 400 },
    { width: 260, height: 400 },
    4,
    200,
  )
  assert.equal(narrow.width, 244)
  assert.equal(narrow.maxWidth, 244)
  assert.equal(narrow.left, 8)
})

test('estimateSelectMenuMinWidth prevents narrow triggers from truncating options and caps at 420', () => {
  assert.equal(estimateSelectMenuMinWidth([]), 96)

  const shortZh: SmSelectOption[] = [
    { value: 'text', label: '文本' },
    { value: 'file', label: '文件' },
  ]
  const zhMinWidth = estimateSelectMenuMinWidth(shortZh)
  assert.ok(zhMinWidth >= 96, `Expected >= 96 for short CJK options, got ${zhMinWidth}`)

  const posForNarrowTrigger = computeSelectMenuPosition(
    { left: 200, top: 120, bottom: 146, width: 66 },
    { width: 1280, height: 800 },
    shortZh.length,
    zhMinWidth,
  )
  assert.ok(posForNarrowTrigger.width >= 96)
  assert.equal(posForNarrowTrigger.maxWidth, 1280 - 16)

  const withDesc: SmSelectOption[] = [
    { value: 'a', label: 'Short', description: 'Detailed description text for wider menu' },
  ]
  assert.ok(estimateSelectMenuMinWidth(withDesc) > zhMinWidth)

  const veryLong: SmSelectOption[] = [
    { value: 'x', label: 'VeryLongOptionName'.repeat(6) },
  ]
  assert.equal(estimateSelectMenuMinWidth(veryLong), 420)
})

test('regression guard: zero native <select> elements remain in frontend/src/components', () => {
  const vueFiles = walkVueFiles(componentsDir)
  assert.ok(vueFiles.length > 0, 'Expected Vue components under frontend/src/components')

  const nativeSelectRe = /<select[\s>]/i
  const offenders: string[] = []
  for (const file of vueFiles) {
    const content = fs.readFileSync(file, 'utf8')
    const stripped = content.replace(/<!--[\s\S]*?-->/g, '')
    if (nativeSelectRe.test(stripped)) {
      offenders.push(path.relative(frontendRoot, file))
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Native <select> found in components (use SmSelect instead): ${offenders.join(', ')}`,
  )
})

test('regression guard: SmSelect stays single-root so parent scoped CSS applies', () => {
  const smSelectPath = path.join(componentsDir, 'common', 'SmSelect.vue')
  const content = fs.readFileSync(smSelectPath, 'utf8')
  assert.equal(
    /inheritAttrs\s*:\s*false/.test(content),
    false,
    'SmSelect.vue must not disable inheritAttrs (would break scoped CSS inheritance)',
  )

  const templateMatch = /<template>([\s\S]*?)<\/template>/.exec(content)
  assert.ok(templateMatch, 'SmSelect.vue must define a <template> block')
  const tpl = templateMatch[1].trim()
  assert.ok(tpl.startsWith('<button'), 'SmSelect.vue template root must start with <button>')
  assert.ok(tpl.endsWith('</button>'), 'SmSelect.vue template root must end with </button>')

  const openButtons = (tpl.match(/<button[\s>]/gi) ?? []).length
  const closeButtons = (tpl.match(/<\/button>/gi) ?? []).length
  assert.equal(openButtons, 1, 'SmSelect.vue must not nest <button> inside <button>')
  assert.equal(closeButtons, 1, 'SmSelect.vue must have exactly one closing </button>')
  assert.ok(tpl.includes('<Teleport'), 'SmSelect.vue should keep <Teleport> inside the single root <button>')
})

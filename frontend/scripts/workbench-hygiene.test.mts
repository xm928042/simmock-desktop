import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import enUS from '../src/i18n/en-US.ts'
import zhCN from '../src/i18n/zh-CN.ts'

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = path.join(frontendRoot, 'src')
const upstreamContractsPath = path.resolve(
  frontendRoot,
  '..',
  '..',
  'simmock-core',
  'schemas',
  'generated',
  'contracts.ts',
)
const localContractsPath = path.join(srcDir, 'types', 'contracts.ts')

function walkSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(fullPath))
    } else if (/\.(ts|mts|js|mjs|vue|css)$/.test(entry.name)) {
      results.push(fullPath)
    }
  }
  return results
}

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = []
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      keys.push(...flattenKeys(value as Record<string, unknown>, full))
    } else {
      keys.push(full)
    }
  }
  return keys.sort()
}

function flattenEntries(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const entries: Record<string, string> = {}
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(entries, flattenEntries(value as Record<string, unknown>, full))
    } else {
      entries[full] = String(value)
    }
  }
  return entries
}

function extractPlaceholders(text: string): string[] {
  const stripped = text.replace(/\{'[^']*'\}/g, '')
  const names = new Set<string>()
  for (const match of stripped.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    if (match[1]) names.add(match[1])
  }
  return [...names].sort()
}

const ZH_NON_CJK_ALLOWLIST = new Set<string>([
  'app.title',
  'varSuggest.badgeFaker',
  'settings.localeEn',
  'api.protocolHttp',
  'api.protocolGraphql',
  'api.protocolSse',
  'api.protocolWebsocket',
  'api.protocolGrpc',
  'api.responseCookies',
  'api.responseSchema',
  'api.cookieHttpOnly',
  'api.cookieSecure',
  'api.cookieSameSite',
  'api.extractSourcePlaceholder',
  'api.bodyJson',
  'api.bodyXml',
  'api.bodyHtml',
  'api.bodyJavascript',
  'api.bodyMultipart',
  'api.bodyUrlencoded',
  'api.bodyForm',
  'api.authBearer',
  'api.authBasic',
  'api.authApiKey',
  'api.authToken',
  'api.grpcEndpointPlaceholder',
  'api.assertionTargetPlaceholder',
  'api.responseTrailers',
  'mock.contentTypeLabel',
  'importExport.formatNative',
  'importExport.formatPostman',
  'importExport.formatOpenApiJson',
  'importExport.formatOpenApiYaml',
  'importExport.formatProto',
  'importExport.formatOpenApi',
  'sync.tokenRefPlaceholder',
  'bank.dsHostPlaceholder',
  'bank.dsDatabasePlaceholder',
  'bank.dsSecretRefPlaceholder',
  'bank.batchVarBulkPH',
  'bank.varSourcePlaceholder',
  'bank.opTypeDbQuery',
  'bank.opTypeRedisCmd',
  'bank.opSqlPlaceholder',
  'bank.opRuntimeVarsPlaceholder',
  'scenarios.stepOverrideBodyPlaceholder',
  'load.unitVu',
  'load.unitRps',
  'load.csvContentPlaceholder',
  'load.op_lt',
  'load.op_lte',
  'load.op_gt',
  'load.op_gte',
  'load.op_eq',
  'load.legendRps',
  'load.legendP50',
  'load.legendP90',
  'load.legendP95',
  'load.legendP99',
  'load.latP50',
  'load.latP90',
  'load.latP95',
  'load.latP99',
  'load.latP999',
  'statusBar.loadMetrics',
  'menuBar.mock',
  'capture.toolbar.harShort',
  'capture.table.colIndex',
])

test('hygiene: zero legacy sidecar references across frontend/src', () => {
  const files = walkSourceFiles(srcDir)
  assert.ok(files.length > 0, 'Expected source files under frontend/src')

  const forbiddenSidecarRe =
    /sidecar|VITE_SIDECAR|get_sidecar_connection|waitForSidecarReady|startingSidecar|sidecarError/i
  for (const file of files) {
    const rel = path.relative(frontendRoot, file)
    assert.equal(
      /sidecar/i.test(rel),
      false,
      `Legacy sidecar file path still exists: ${rel}`,
    )
    const content = fs.readFileSync(file, 'utf8')
    const match = forbiddenSidecarRe.exec(content)
    assert.equal(
      match,
      null,
      `Legacy sidecar reference "${match?.[0] ?? ''}" found in ${rel}`,
    )
  }
})

test('hygiene: zero v-html and zero "as any" across frontend/src', () => {
  const files = walkSourceFiles(srcDir)
  const vHtmlRe = /\bv-html\b/
  const asAnyRe = /\bas\s+any\b/

  for (const file of files) {
    const rel = path.relative(frontendRoot, file)
    const content = fs.readFileSync(file, 'utf8')
    assert.equal(vHtmlRe.test(content), false, `Forbidden v-html directive found in ${rel}`)
    assert.equal(asAnyRe.test(content), false, `Forbidden "as any" cast found in ${rel}`)
  }
})

test('hygiene: zero v1/v2/v3 version suffix baggage in paths or source code', () => {
  const files = walkSourceFiles(srcDir)
  const versionTagRe = /\bv[123]\b/

  for (const file of files) {
    const rel = path.relative(frontendRoot, file)
    assert.equal(
      versionTagRe.test(rel),
      false,
      `Forbidden version suffix in file path: ${rel}`,
    )
    const content = fs.readFileSync(file, 'utf8')
    const match = versionTagRe.exec(content)
    assert.equal(
      match,
      null,
      `Forbidden version suffix "${match?.[0] ?? ''}" found in ${rel}`,
    )
  }
})

test('hygiene: zero JS sandbox executors, pm.* runtime calls, eval(), or new Function()', () => {
  const files = walkSourceFiles(srcDir)
  const forbiddenJsSandboxRe =
    /\beval\s*\(|\bnew\s+Function\s*\(|\bpm\.(?:test|expect|environment|variables|globals|collectionVariables|response|request|sendRequest|info|execution)\b|\b(?:quickjs|boa_engine|rquickjs)\b|\bvm\.runIn/i

  for (const file of files) {
    const rel = path.relative(frontendRoot, file)
    const content = fs.readFileSync(file, 'utf8')
    const match = forbiddenJsSandboxRe.exec(content)
    assert.equal(
      match,
      null,
      `Forbidden JS sandbox / dynamic eval pattern "${match?.[0] ?? ''}" found in ${rel}`,
    )
  }
})

test('hygiene: frontend contracts.ts stays byte-identical with simmock-core generated contracts', () => {
  assert.equal(fs.existsSync(localContractsPath), true, 'Missing frontend/src/types/contracts.ts')
  if (fs.existsSync(upstreamContractsPath)) {
    const localContent = fs.readFileSync(localContractsPath, 'utf8')
    const upstreamContent = fs.readFileSync(upstreamContractsPath, 'utf8')
    assert.equal(
      localContent,
      upstreamContent,
      'frontend/src/types/contracts.ts drifted from simmock-core/schemas/generated/contracts.ts',
    )
  }
})

test('hygiene: zh-CN and en-US i18n bundles are 100% key-symmetric with zero sidecar wording', () => {
  const zhKeys = flattenKeys(zhCN as unknown as Record<string, unknown>)
  const enKeys = flattenKeys(enUS as unknown as Record<string, unknown>)
  assert.deepEqual(zhKeys, enKeys, 'i18n key mismatch between zh-CN.ts and en-US.ts')
  assert.equal(/sidecar/i.test(JSON.stringify(zhCN)), false, 'zh-CN still contains sidecar text')
  assert.equal(/sidecar/i.test(JSON.stringify(enUS)), false, 'en-US still contains sidecar text')
})

test('hygiene: i18n placeholder parity between zh-CN and en-US', () => {
  const zhEntries = flattenEntries(zhCN as unknown as Record<string, unknown>)
  const enEntries = flattenEntries(enUS as unknown as Record<string, unknown>)
  const mismatches: string[] = []
  for (const [key, zhVal] of Object.entries(zhEntries)) {
    if (!(key in enEntries)) continue
    const zhParams = extractPlaceholders(zhVal)
    const enParams = extractPlaceholders(enEntries[key])
    if (zhParams.join(',') !== enParams.join(',')) {
      mismatches.push(`${key}: zh=[${zhParams.join(',')}] en=[${enParams.join(',')}]`)
    }
  }
  assert.deepEqual(mismatches, [], `i18n placeholder mismatches:\n${mismatches.join('\n')}`)
})

test('hygiene: all static t() / $t() key references exist in both zh-CN and en-US', () => {
  const zhEntries = flattenEntries(zhCN as unknown as Record<string, unknown>)
  const enEntries = flattenEntries(enUS as unknown as Record<string, unknown>)
  const files = walkSourceFiles(srcDir).filter((file) => {
    const rel = path.relative(srcDir, file)
    return /\.(vue|ts)$/.test(file) && !rel.startsWith(`i18n${path.sep}`)
  })
  const callRe = /(?:\$t|\bt)\(\s*['"]([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+)['"]/g
  const missing: string[] = []
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8')
    const rel = path.relative(frontendRoot, file)
    for (const match of content.matchAll(callRe)) {
      const key = match[1]
      if (!key) continue
      if (!(key in zhEntries) || !(key in enEntries)) {
        missing.push(`${rel}: ${key}`)
      }
    }
  }
  assert.deepEqual(missing, [], `Missing i18n keys referenced in src:\n${missing.join('\n')}`)
})

test('hygiene: non-CJK values in zh-CN.ts stay within the explicit technical allowlist', () => {
  const zhEntries = flattenEntries(zhCN as unknown as Record<string, unknown>)
  const unexpected: string[] = []
  for (const [key, val] of Object.entries(zhEntries)) {
    if (!/[\u4e00-\u9fff]/.test(val) && !ZH_NON_CJK_ALLOWLIST.has(key)) {
      unexpected.push(`${key} = ${JSON.stringify(val)}`)
    }
  }
  assert.deepEqual(
    unexpected,
    [],
    `Untranslated non-CJK entries in zh-CN.ts:\n${unexpected.join('\n')}`,
  )
})

test('hygiene: zh-CN and en-US contain zero HTML-like tag patterns', () => {
  const htmlLikeRe = /<[^>\s]+>/
  const violations: string[] = []
  for (const [bundleName, bundle] of [
    ['zh-CN', zhCN],
    ['en-US', enUS],
  ] as const) {
    const entries = flattenEntries(bundle as unknown as Record<string, unknown>)
    for (const [key, val] of Object.entries(entries)) {
      const match = htmlLikeRe.exec(val)
      if (match) {
        violations.push(`${bundleName}:${key} contains "${match[0]}"`)
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `HTML-like patterns trigger intlify XSS warnings:\n${violations.join('\n')}`,
  )
})

test('hygiene: package.json and README.md contain zero element-plus or legacy sidecar references', () => {
  const pkgRaw = fs.readFileSync(path.join(frontendRoot, 'package.json'), 'utf8')
  assert.equal(/element-plus/i.test(pkgRaw), false, 'package.json must not depend on element-plus')
  assert.equal(/sidecar/i.test(pkgRaw), false, 'package.json must not reference legacy sidecar')

  const readmePath = path.resolve(frontendRoot, '..', 'README.md')
  const readmeRaw = fs.readFileSync(readmePath, 'utf8')
  assert.equal(/sidecar|VITE_SIDECAR|Element Plus|FastAPI/i.test(readmeRaw), false, 'README.md still contains legacy sidecar or Element Plus docs')
  assert.equal(/\bv[123]\b/.test(readmeRaw), false, 'README.md must not carry v1/v2/v3 version suffix baggage')
})

test('hygiene: redundant settings button stays removed from capture toolbar', () => {
  const capturePath = path.join(srcDir, 'components', 'capture', 'TrafficCaptureWorkbenchPane.vue')
  const captureSource = fs.readFileSync(capturePath, 'utf8')
  const toolbarMatch = /<header\s+class="cap-toolbar">([\s\S]*?)<\/header>/.exec(captureSource)
  assert.ok(toolbarMatch, 'Expected <header class="cap-toolbar"> in TrafficCaptureWorkbenchPane.vue')
  assert.equal(/<Settings\b/.test(toolbarMatch[1]), false, 'Capture toolbar must not render a duplicate <Settings> button')
})

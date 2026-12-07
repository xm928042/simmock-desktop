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

test('hygiene: package.json and README.md contain zero element-plus or legacy sidecar references', () => {
  const pkgRaw = fs.readFileSync(path.join(frontendRoot, 'package.json'), 'utf8')
  assert.equal(/element-plus/i.test(pkgRaw), false, 'package.json must not depend on element-plus')
  assert.equal(/sidecar/i.test(pkgRaw), false, 'package.json must not reference legacy sidecar')

  const readmePath = path.resolve(frontendRoot, '..', 'README.md')
  const readmeRaw = fs.readFileSync(readmePath, 'utf8')
  assert.equal(/sidecar|VITE_SIDECAR|Element Plus|FastAPI/i.test(readmeRaw), false, 'README.md still contains legacy sidecar or Element Plus docs')
  assert.equal(/\bv[123]\b/.test(readmeRaw), false, 'README.md must not carry v1/v2/v3 version suffix baggage')
})

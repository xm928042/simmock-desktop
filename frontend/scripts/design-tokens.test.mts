import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { formatShortcut } from '../src/utils/shortcut.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const stylesDir = path.join(rootDir, 'src', 'styles')

function extractVars(css: string): Record<string, string> {
  const vars: Record<string, string> = {}
  const re = /(--sm-[a-z0-9-]+)\s*:\s*([^;]+);/gi
  for (const m of css.matchAll(re)) {
    vars[m[1].trim()] = m[2].trim().replace(/\s+/g, ' ')
  }
  return vars
}

type RGB = [number, number, number]

function parseColor(raw: string, backdrop: RGB): RGB {
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw.trim())
  if (hexMatch) {
    let h = hexMatch[1]
    if (h.length === 3) h = h.split('').map((c) => c + c).join('')
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
    ]
  }
  const rgbaMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(raw.trim())
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1])
    const g = Number(rgbaMatch[2])
    const b = Number(rgbaMatch[3])
    const a = rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1
    return [
      Math.round(r * a + backdrop[0] * (1 - a)),
      Math.round(g * a + backdrop[1] * (1 - a)),
      Math.round(b * a + backdrop[2] * (1 - a)),
    ]
  }
  throw new Error(`Unsupported color format in token check: ${raw}`)
}

function luminance([r, g, b]: RGB): number {
  const lin = [r, g, b].map((c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}

function contrastRatio(fgRaw: string, bgRaw: string, baseSurface: RGB): number {
  const bg = parseColor(bgRaw, baseSurface)
  const fg = parseColor(fgRaw, bg)
  const l1 = luminance(fg)
  const l2 = luminance(bg)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function walkFiles(dir: string, ext: string): string[] {
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, ext))
    else if (entry.name.endsWith(ext)) out.push(full)
  }
  return out
}

test('Light and Dark MASTER.md tokens satisfy WCAG >= 4.5:1 across text and method chips', () => {
  const tokensCss = fs.readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8')
  const darkCss = fs.readFileSync(path.join(stylesDir, 'dark.css'), 'utf8')
  const light = extractVars(tokensCss)
  const dark = { ...light, ...extractVars(darkCss) }

  const lightPairs: Array<[string, string]> = [
    ['--sm-text-primary', '--sm-bg-surface'],
    ['--sm-text-regular', '--sm-bg-surface'],
    ['--sm-text-secondary', '--sm-bg-surface'],
    ['--sm-text-muted', '--sm-bg-surface'],
    ['--sm-text-muted', '--sm-bg-canvas'],
    ['--sm-on-primary', '--sm-primary'],
    ['--sm-success', '--sm-success-soft'],
    ['--sm-warning', '--sm-warning-soft'],
    ['--sm-danger', '--sm-danger-soft'],
    ['--sm-method-get-fg', '--sm-method-get-bg'],
    ['--sm-method-post-fg', '--sm-method-post-bg'],
    ['--sm-method-put-fg', '--sm-method-put-bg'],
    ['--sm-method-delete-fg', '--sm-method-delete-bg'],
    ['--sm-method-other-fg', '--sm-method-other-bg'],
  ]

  const lightSurface: RGB = [255, 255, 255]
  for (const [fgKey, bgKey] of lightPairs) {
    assert.ok(light[fgKey], `Missing light token ${fgKey}`)
    assert.ok(light[bgKey], `Missing light token ${bgKey}`)
    const ratio = contrastRatio(light[fgKey], light[bgKey], lightSurface)
    assert.ok(ratio >= 4.5, `Light contrast too low for ${fgKey} on ${bgKey}: ${ratio.toFixed(2)}`)
  }

  const darkSurface = parseColor(dark['--sm-bg-surface'], [23, 24, 27])
  for (const [fgKey, bgKey] of lightPairs) {
    assert.ok(dark[fgKey], `Missing dark token ${fgKey}`)
    assert.ok(dark[bgKey], `Missing dark token ${bgKey}`)
    const ratio = contrastRatio(dark[fgKey], dark[bgKey], darkSurface)
    assert.ok(ratio >= 4.5, `Dark contrast too low for ${fgKey} on ${bgKey}: ${ratio.toFixed(2)}`)
  }

  // Also enforce WCAG >= 4.5:1 across workbench.css (--sm-wb-*) dark & light blocks.
  const workbenchCss = fs.readFileSync(path.join(stylesDir, 'workbench.css'), 'utf8')
  const wbDarkBlock = /:root,\s*:root\[data-theme='dark'\],\s*html\.dark\s*\{([\s\S]*?)\n\}/.exec(workbenchCss)?.[1] ?? ''
  const wbLightBlock = /:root\[data-theme='light'\]\s*\{([\s\S]*?)\n\}/.exec(workbenchCss)?.[1] ?? ''
  assert.ok(wbDarkBlock.length > 0, 'Missing dark block in workbench.css')
  assert.ok(wbLightBlock.length > 0, 'Missing light block in workbench.css')

  const wbDark = extractVars(wbDarkBlock)
  const wbLight = extractVars(wbLightBlock)

  const wbPairs: Array<[string, string]> = [
    ['--sm-wb-text', '--sm-wb-panel'],
    ['--sm-wb-text-regular', '--sm-wb-panel'],
    ['--sm-wb-text-secondary', '--sm-wb-panel'],
    ['--sm-wb-text-muted', '--sm-wb-panel'],
    ['--sm-wb-text-muted', '--sm-wb-panel-alt'],
    ['--sm-wb-text-muted', '--sm-wb-elevated'],
    ['--sm-wb-text-muted', '--sm-wb-hover'],
    ['--sm-wb-on-accent', '--sm-wb-accent'],
    ['--sm-badge-get-fg', '--sm-badge-get-bg'],
    ['--sm-badge-post-fg', '--sm-badge-post-bg'],
    ['--sm-badge-put-fg', '--sm-badge-put-bg'],
    ['--sm-badge-patch-fg', '--sm-badge-patch-bg'],
    ['--sm-badge-delete-fg', '--sm-badge-delete-bg'],
  ]

  const wbDarkBase = parseColor(wbDark['--sm-wb-panel'], [23, 24, 27])
  for (const [fgKey, bgKey] of wbPairs) {
    assert.ok(wbDark[fgKey], `Missing wb dark token ${fgKey}`)
    assert.ok(wbDark[bgKey], `Missing wb dark token ${bgKey}`)
    const ratio = contrastRatio(wbDark[fgKey], wbDark[bgKey], wbDarkBase)
    assert.ok(ratio >= 4.5, `WB Dark contrast too low for ${fgKey} on ${bgKey}: ${ratio.toFixed(2)}`)
  }

  for (const [fgKey, bgKey] of wbPairs) {
    assert.ok(wbLight[fgKey], `Missing wb light token ${fgKey}`)
    assert.ok(wbLight[bgKey], `Missing wb light token ${bgKey}`)
    const ratio = contrastRatio(wbLight[fgKey], wbLight[bgKey], lightSurface)
    assert.ok(ratio >= 4.5, `WB Light contrast too low for ${fgKey} on ${bgKey}: ${ratio.toFixed(2)}`)
  }

  // Ensure POST method badge remains aligned with blue family (matching tokens.css & simmock-server).
  const [lr, lg, lb] = parseColor(wbLight['--sm-badge-post-fg'], lightSurface)
  assert.ok(lb > lr && lb > lg, `Expected light POST badge fg to be blue, got ${wbLight['--sm-badge-post-fg']}`)
  const [dr, dg, db] = parseColor(wbDark['--sm-badge-post-fg'], wbDarkBase)
  assert.ok(db > dr && db > dg, `Expected dark POST badge fg to be blue, got ${wbDark['--sm-badge-post-fg']}`)

  // Ensure CommandPaletteModal stays instant (0ms keyboard action rule).
  const paletteVue = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'modals', 'CommandPaletteModal.vue'),
    'utf8',
  )
  assert.equal(/<Transition\b/.test(paletteVue), false, 'CommandPaletteModal must not animate open/close')
})

test('formatShortcut adapts to macOS vs Windows/Linux', () => {
  assert.equal(formatShortcut('K', 'macos'), '⌘K')
  assert.equal(formatShortcut('Z', 'macos'), '⌘Z')
  assert.equal(formatShortcut('Enter', 'macos'), '⌘↵')
  assert.equal(formatShortcut('K', 'windows'), 'Ctrl+K')
  assert.equal(formatShortcut('Z', 'windows'), 'Ctrl+Z')
  assert.equal(formatShortcut('K', 'linux'), 'Ctrl+K')
})

test('No scoped hex/rgb colors, emojis, backdrop-filter blur, or z-index 9999 in Vue SFCs', () => {
  const srcDir = path.join(rootDir, 'src')
  const vueFiles = walkFiles(srcDir, '.vue')
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u
  for (const file of vueFiles) {
    const content = fs.readFileSync(file, 'utf8')
    assert.equal(emojiRe.test(content), false, `Emoji found in ${path.relative(rootDir, file)}`)
    assert.equal(/backdrop-filter\s*:/i.test(content), false, `backdrop-filter found in ${file}`)
    assert.equal(/z-index\s*:\s*9999/i.test(content), false, `z-index: 9999 found in ${file}`)
    for (const styleMatch of content.matchAll(/<style[^>]*scoped[^>]*>([\s\S]*?)<\/style>/gi)) {
      const styleBody = styleMatch[1]
      assert.equal(
        /#[0-9a-f]{3,8}\b|rgba?\(/i.test(styleBody),
        false,
        `Bare color literal found in <style scoped> of ${path.relative(rootDir, file)}`,
      )
    }
  }
})

test('macOS Overlay topbar reserves --sm-topbar-left-inset and enables Tauri drag regions', () => {
  const platformCss = fs.readFileSync(path.join(stylesDir, 'platform.css'), 'utf8')
  assert.match(platformCss, /:root\[data-platform='macos'\]/)
  assert.match(platformCss, /--sm-topbar-left-inset:\s*78px/)

  const topbarVue = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'workbench', 'TopWorkbenchBar.vue'),
    'utf8',
  )
  assert.match(topbarVue, /var\(--sm-topbar-left-inset/)
  assert.match(
    topbarVue,
    /<header[^>]*class="top-workbench-bar"[^>]*data-tauri-drag-region="deep"/,
  )
  assert.equal(
    /class="bar-section[^"]*"[^>]*data-tauri-drag-region/.test(topbarVue),
    false,
    '.bar-section must not carry bare data-tauri-drag-region that shadows deep dragging',
  )
  for (const match of topbarVue.matchAll(/<div[^>]*class="[^"]*(?:popover-menu|bar-error-toast)[^"]*"[^>]*>/g)) {
    assert.match(
      match[0],
      /data-tauri-drag-region="false"/,
      `Floating overlay inside topbar must disable dragging: ${match[0]}`,
    )
  }
})

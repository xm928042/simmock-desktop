import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { CAPTURE_COLOR_MARKS } from '../src/utils/captureHelpers.ts'
import { formatShortcut } from '../src/utils/shortcut.ts'
import {
  THEME_TRANSITION_CLASS,
  applyThemeToDocument,
  clearThemeTransitionTimer,
} from '../src/utils/themeTransition.ts'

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
    ['--sm-text-primary', '--sm-row-selected-bg'],
    ['--sm-text-regular', '--sm-row-selected-bg'],
    ['--sm-primary', '--sm-row-selected-bg'],
  ]

  const lightSurface: RGB = [255, 255, 255]
  for (const [fgKey, bgKey] of lightPairs) {
    assert.ok(light[fgKey], `Missing light token ${fgKey}`)
    assert.ok(light[bgKey], `Missing light token ${bgKey}`)
    const ratio = contrastRatio(light[fgKey], light[bgKey], lightSurface)
    assert.ok(ratio >= 4.5, `Light contrast too low for ${fgKey} on ${bgKey}: ${ratio.toFixed(2)}`)
  }
  for (const tokenKey of ['--sm-row-selected-border', '--sm-row-selected-halo']) {
    assert.ok(light[tokenKey], `Missing light token ${tokenKey}`)
    assert.ok(dark[tokenKey], `Missing dark token ${tokenKey}`)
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

test('Cross-platform font stacks include Noto Sans SC Variable and JetBrains Mono weights 400-700', () => {
  const tokensCss = fs.readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8')
  const vars = extractVars(tokensCss)
  assert.match(vars['--sm-font-sans'] ?? '', /'Noto Sans SC Variable'/)
  assert.match(vars['--sm-font-mono'] ?? '', /'Noto Sans SC Variable'/)
  assert.match(vars['--sm-font-mono'] ?? '', /'Microsoft YaHei UI'/)
  assert.ok(vars['--sm-windowbar-h'], 'Missing --sm-windowbar-h token')
  assert.ok(vars['--sm-window-close-hover-bg'], 'Missing --sm-window-close-hover-bg token')
  assert.ok(vars['--sm-window-close-hover-fg'], 'Missing --sm-window-close-hover-fg token')
  assert.ok(vars['--sm-z-menubar'], 'Missing --sm-z-menubar token')

  const mainTs = fs.readFileSync(path.join(rootDir, 'src', 'main.ts'), 'utf8')
  assert.match(mainTs, /@fontsource-variable\/noto-sans-sc/)
  assert.match(mainTs, /@fontsource\/jetbrains-mono\/600\.css/)
  assert.match(mainTs, /@fontsource\/jetbrains-mono\/700\.css/)

  const monacoVue = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'MonacoTemplateEditor.vue'),
    'utf8',
  )
  assert.match(monacoVue, /Noto Sans SC Variable/)

  const captureVue = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'capture', 'TrafficCaptureWorkbenchPane.vue'),
    'utf8',
  )
  assert.equal(/class="cap-table-head sm-mono"/.test(captureVue), false)
  assert.equal(/class="filter-count sm-mono"/.test(captureVue), false)
  assert.equal(/class="timing-leg-item sm-mono"/.test(captureVue), false)
})

function rgbToHue([r, g, b]: RGB): number {
  const rs = r / 255
  const gs = g / 255
  const bs = b / 255
  const max = Math.max(rs, gs, bs)
  const min = Math.min(rs, gs, bs)
  const d = max - min
  if (d === 0) return 0
  let h = 0
  if (max === rs) h = ((gs - bs) / d) % 6
  else if (max === gs) h = (bs - rs) / d + 2
  else h = (rs - gs) / d + 4
  h *= 60
  return h < 0 ? h + 360 : h
}

function circularHueDiff(a: number, b: number): number {
  const d = Math.abs(a - b) % 360
  return Math.min(d, 360 - d)
}

test('Capture color marks satisfy WCAG contrast and hue separation in light and dark themes', () => {
  const tokensCss = fs.readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8')
  const darkCss = fs.readFileSync(path.join(stylesDir, 'dark.css'), 'utf8')
  const light = extractVars(tokensCss)
  const dark = { ...light, ...extractVars(darkCss) }

  assert.equal(light['--sm-mark-orange-dot'], undefined, 'Stale --sm-mark-orange-dot must be removed from tokens.css')
  assert.equal(dark['--sm-mark-orange-dot'], undefined, 'Stale --sm-mark-orange-dot must be removed from dark.css')

  const themes: Array<{ name: string; vars: Record<string, string>; surface: RGB }> = [
    { name: 'light', vars: light, surface: [255, 255, 255] },
    { name: 'dark', vars: dark, surface: parseColor(dark['--sm-bg-surface'], [23, 24, 27]) },
  ]

  for (const theme of themes) {
    assert.ok(theme.vars['--sm-mark-amber-check'], `Missing ${theme.name} token --sm-mark-amber-check`)
    const hues: Array<{ color: string; hue: number }> = []

    for (const c of CAPTURE_COLOR_MARKS) {
      const dotKey = `--sm-mark-${c}-dot`
      const bgKey = `--sm-mark-${c}-bg`
      const hoverKey = `--sm-mark-${c}-bg-hover`
      assert.ok(theme.vars[dotKey], `Missing ${theme.name} token ${dotKey}`)
      assert.ok(theme.vars[bgKey], `Missing ${theme.name} token ${bgKey}`)
      assert.ok(theme.vars[hoverKey], `Missing ${theme.name} token ${hoverKey}`)

      for (const fgKey of ['--sm-text-primary', '--sm-text-regular', '--sm-text-secondary']) {
        const ratio = contrastRatio(theme.vars[fgKey], theme.vars[bgKey], theme.surface)
        assert.ok(
          ratio >= 4.5,
          `${theme.name} contrast too low for ${fgKey} on ${bgKey}: ${ratio.toFixed(2)}`,
        )
      }

      const checkKey = c === 'amber' ? '--sm-mark-amber-check' : '--sm-on-primary'
      const checkRatio = contrastRatio(theme.vars[checkKey], theme.vars[dotKey], theme.surface)
      assert.ok(
        checkRatio >= 3.0,
        `${theme.name} checkmark contrast too low for ${checkKey} on ${dotKey}: ${checkRatio.toFixed(2)}`,
      )

      hues.push({ color: c, hue: rgbToHue(parseColor(theme.vars[dotKey], theme.surface)) })
    }

    for (let i = 0; i < hues.length; i++) {
      for (let j = i + 1; j < hues.length; j++) {
        const diff = circularHueDiff(hues[i].hue, hues[j].hue)
        assert.ok(
          diff >= 28,
          `${theme.name} hue separation too small between ${hues[i].color} (${hues[i].hue.toFixed(1)}°) and ${hues[j].color} (${hues[j].hue.toFixed(1)}°): ${diff.toFixed(1)}°`,
        )
      }
    }
  }
})

function createMockRoot(initialTheme?: 'dark' | 'light', initialBg = '#17181b') {
  const classes = new Set<string>()
  const styles = new Map<string, string>()
  if (initialBg) styles.set('background-color', initialBg)
  const dataset: Record<string, string | undefined> = {}
  if (initialTheme) dataset.theme = initialTheme
  if (initialTheme === 'dark') classes.add('dark')
  let reflowReads = 0

  const root = {
    dataset,
    style: {
      removeProperty(prop: string) {
        styles.delete(prop)
      },
      getPropertyValue(prop: string) {
        return styles.get(prop) ?? ''
      },
    },
    classList: {
      add(name: string) {
        classes.add(name)
      },
      remove(name: string) {
        classes.delete(name)
      },
      contains(name: string) {
        return classes.has(name)
      },
      toggle(name: string, force?: boolean) {
        if (force === true) {
          classes.add(name)
          return true
        }
        if (force === false) {
          classes.delete(name)
          return false
        }
        if (classes.has(name)) {
          classes.delete(name)
          return false
        }
        classes.add(name)
        return true
      },
    },
    get offsetHeight() {
      reflowReads += 1
      return 0
    },
  }

  return {
    root: root as unknown as HTMLElement,
    classes,
    styles,
    dataset,
    getReflowReads: () => reflowReads,
  }
}

test('applyThemeToDocument animates theme switches safely, clears inline bg, and handles rapid toggles', async () => {
  try {
    // Startup init: animate=false sets attrs & clears inline background without transitioning class.
    const boot = createMockRoot(undefined, '#17181b')
    const bootAnimated = applyThemeToDocument('dark', { animate: false, root: boot.root })
    assert.equal(bootAnimated, false)
    assert.equal(boot.dataset.theme, 'dark')
    assert.equal(boot.classes.has('dark'), true)
    assert.equal(boot.classes.has(THEME_TRANSITION_CLASS), false)
    assert.equal(boot.styles.has('background-color'), false)
    assert.equal(boot.getReflowReads(), 0)

    // Same-theme write does not trigger transition.
    const noopAnimated = applyThemeToDocument('dark', { animate: true, root: boot.root, cleanupMs: 40 })
    assert.equal(noopAnimated, false)
    assert.equal(boot.classes.has(THEME_TRANSITION_CLASS), false)

    // Real theme switch adds transition class, forces reflow, updates attrs, then cleans up.
    const switched = applyThemeToDocument('light', { animate: true, root: boot.root, cleanupMs: 40 })
    assert.equal(switched, true)
    assert.equal(boot.dataset.theme, 'light')
    assert.equal(boot.classes.has('dark'), false)
    assert.equal(boot.classes.has(THEME_TRANSITION_CLASS), true)
    assert.equal(boot.getReflowReads(), 1)

    await new Promise((resolve) => setTimeout(resolve, 65))
    assert.equal(boot.classes.has(THEME_TRANSITION_CLASS), false)

    // Rapid toggle resets cleanup timer so transition class stays active until latest switch settles.
    assert.equal(applyThemeToDocument('dark', { animate: true, root: boot.root, cleanupMs: 55 }), true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(boot.classes.has(THEME_TRANSITION_CLASS), true)
    assert.equal(applyThemeToDocument('light', { animate: true, root: boot.root, cleanupMs: 60 }), true)
    await new Promise((resolve) => setTimeout(resolve, 35))
    assert.equal(boot.classes.has(THEME_TRANSITION_CLASS), true)
    await new Promise((resolve) => setTimeout(resolve, 45))
    assert.equal(boot.classes.has(THEME_TRANSITION_CLASS), false)
  } finally {
    clearThemeTransitionTimer()
  }
})

test('Theme transition, dual-layer rail icons, and collapsible sidebar motion contracts exist', () => {
  const tokensCss = fs.readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8')
  assert.match(tokensCss, /:root\.sm-theme-transitioning/)
  assert.match(tokensCss, /:not\(\[data-sm-motion-preserve\]\)/)
  assert.match(
    tokensCss,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*:root\.sm-theme-transitioning/,
  )

  const railVue = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'workbench', 'ActivityRail.vue'),
    'utf8',
  )
  assert.match(railVue, /rail-icon-swap--theme/)
  assert.match(railVue, /<Sun\b/)
  assert.match(railVue, /<Moon\b/)
  assert.match(railVue, /rail-icon-swap--sidebar/)
  assert.match(railVue, /<PanelLeftOpen\b/)
  assert.match(railVue, /<PanelLeftClose\b/)
  assert.match(railVue, /data-sm-motion-preserve/)

  const appVue = fs.readFileSync(path.join(rootDir, 'src', 'App.vue'), 'utf8')
  assert.match(appVue, /class="sm-sidebar-slot"/)
  assert.match(appVue, /:inert="workbench\.sidebarCollapsed \|\| undefined"/)
  assert.match(appVue, /data-sm-motion-preserve/)

  const workbenchCss = fs.readFileSync(path.join(stylesDir, 'workbench.css'), 'utf8')
  assert.match(workbenchCss, /\.sm-sidebar-slot\s*\{[\s\S]*overflow:\s*visible;/)
  assert.match(workbenchCss, /\.sm-sidebar-slot-inner\s*\{/)
  assert.match(
    workbenchCss,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.sm-sidebar-slot/,
  )

  const hoverCardVue = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'workbench', 'SidebarItemHoverCard.vue'),
    'utf8',
  )
  assert.match(hoverCardVue, /sm-hover-card/)
  assert.match(hoverCardVue, /is-repositioning/)
  assert.match(
    hoverCardVue,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.sm-hover-card-enter-active/,
  )

  const apiWorkbenchVue = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'api', 'ApiWorkbenchPane.vue'),
    'utf8',
  )
  assert.match(apiWorkbenchVue, /is-split-animating/)
  assert.match(apiWorkbenchVue, /calc\(100% - 34px\)/)
  assert.match(
    apiWorkbenchVue,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.workbench-split\.is-split-animating/,
  )

  const responseInspectorVue = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'api', 'ResponseInspectorPane.vue'),
    'utf8',
  )
  assert.match(responseInspectorVue, /sm-resp-mode/)
  assert.match(responseInspectorVue, /sm-resp-body/)
  assert.match(responseInspectorVue, /response-collapse-chevron/)
  assert.match(
    responseInspectorVue,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.response-collapse-chevron/,
  )
})

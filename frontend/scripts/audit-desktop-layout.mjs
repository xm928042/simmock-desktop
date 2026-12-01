import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(frontendDir, '..')
const pythonBin = '/Users/zhouxiongwang/Documents/SimMock/backend/.venv/bin/python'

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'simmock-pw-audit-'))
const sidecarToken = `pw-tok-${crypto.randomBytes(12).toString('hex')}`
const sidecarPort = await getFreePort()

const sidecarProc = spawn(
  pythonBin,
  ['-m', 'app.main', '--control-port', String(sidecarPort), '--data-dir', tempDataDir],
  {
    cwd: path.join(repoRoot, 'sidecar'),
    env: {
      ...process.env,
      PYTHONPATH: `${path.join(repoRoot, 'packages/simmock-engine')}:${path.join(repoRoot, 'sidecar')}`,
      SIMMOCK_SIDECAR_TOKEN: sidecarToken,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  },
)

sidecarProc.stderr.on('data', (chunk) => {
  process.stderr.write(`[sidecar] ${chunk}`)
})

let viteProc = null
let browser = null

try {
  await waitForHttp(`http://127.0.0.1:${sidecarPort}/health`, 15000)

  viteProc = spawn(
    path.join(frontendDir, 'node_modules', '.bin', 'vite'),
    ['--host', '127.0.0.1', '--port', '5173', '--strictPort'],
    {
      cwd: frontendDir,
      env: {
        ...process.env,
        VITE_SIDECAR_PORT: String(sidecarPort),
        VITE_SIDECAR_TOKEN: sidecarToken,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  await waitForHttp('http://127.0.0.1:5173', 15000)

function resolveChromiumExecutable() {
  try {
    const def = chromium.executablePath()
    if (def && fs.existsSync(def)) return def
  } catch {
    // fallback below
  }
  const cacheDir = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
  if (fs.existsSync(cacheDir)) {
    const entries = fs.readdirSync(cacheDir).sort().reverse()
    for (const dir of entries) {
      if (dir.startsWith('chromium_headless_shell-')) {
        const candidate = path.join(cacheDir, dir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell')
        if (fs.existsSync(candidate)) return candidate
      }
      if (dir.startsWith('chromium-')) {
        const candidate = path.join(
          cacheDir,
          dir,
          'chrome-mac-arm64',
          'Google Chrome for Testing.app',
          'Contents',
          'MacOS',
          'Google Chrome for Testing',
        )
        if (fs.existsSync(candidate)) return candidate
      }
    }
  }
  return undefined
}

  const executablePath = resolveChromiumExecutable()
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  const context = await browser.newContext()
  const page = await context.newPage()

  const consoleErrors = []
  const pageErrors = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => {
    pageErrors.push(String(err))
  })

  const resolutions = [
    { width: 1024, height: 680, name: 'compact-1024' },
    { width: 1280, height: 720, name: 'standard-1280' },
    { width: 1440, height: 900, name: 'standard-1440' },
    { width: 1920, height: 1080, name: 'wide-1920' },
    { width: 2560, height: 1440, name: 'ultrawide-2560' },
  ]
  const themes = ['light', 'dark']

  for (const theme of themes) {
    await page.addInitScript((t) => {
      localStorage.setItem('simmock.theme', t)
    }, theme)

    for (const res of resolutions) {
      await page.setViewportSize({ width: res.width, height: res.height })
      await page.goto('http://127.0.0.1:5173', { waitUntil: 'networkidle' })
      await page.waitForSelector('[data-testid="workspace-tree"]')
      await page.waitForSelector('[data-testid^="api-node-"]', { timeout: 10000 })

      const audit = await page.evaluate((expectedTheme) => {
        const docEl = document.documentElement
        const shell = document.querySelector('[data-testid="ide-shell"]')
        const topbar = document.querySelector('[data-testid="top-service-bar"]')
        const rail = document.querySelector('[data-testid="nav-rail"]')
        const main = document.querySelector('[data-testid="ide-main"]')
        const apiNodes = document.querySelectorAll('[data-testid^="api-node-"]')

        const topRect = topbar?.getBoundingClientRect()
        const railRect = rail?.getBoundingClientRect()
        const mainRect = main?.getBoundingClientRect()

        const lsDump = JSON.stringify(localStorage)
        const ssDump = JSON.stringify(sessionStorage)
        return {
          dataTheme: docEl.dataset.theme,
          expectedTheme,
          scrollWidth: docEl.scrollWidth,
          innerWidth: window.innerWidth,
          shellHeight: shell?.getBoundingClientRect().height ?? 0,
          topbarHeight: topRect?.height ?? 0,
          railRight: railRect?.right ?? 0,
          mainLeft: mainRect?.left ?? 0,
          mainWidth: mainRect?.width ?? 0,
          apiCount: apiNodes.length,
          lsDump,
          ssDump,
        }
      }, theme)

      const fontReport = await page.evaluate(async () => {
        await document.fonts.ready
        const families = Array.from(document.fonts).map((f) => `${f.family}:${f.status}`)
        return {
          hasInter: Array.from(document.fonts).some((f) => f.family.includes('Inter') && f.status === 'loaded'),
          hasMono: Array.from(document.fonts).some((f) => f.family.includes('JetBrains Mono')),
          count: families.length,
        }
      })

      assert.equal(audit.dataTheme, theme, `Theme mismatch on ${res.name}`)
      assert.ok(fontReport.hasInter, `Inter font failed to load on ${res.name}/${theme}`)
      assert.ok(fontReport.hasMono, `JetBrains Mono font missing on ${res.name}/${theme}`)
      assert.ok(
        audit.scrollWidth <= audit.innerWidth,
        `Horizontal overflow on ${res.name}/${theme}: ${audit.scrollWidth} > ${audit.innerWidth}`,
      )
      assert.ok(audit.topbarHeight <= 44 && audit.topbarHeight >= 36, `Topbar height bad on ${res.name}`)
      assert.ok(audit.mainLeft >= audit.railRight, `NavRail overlaps main on ${res.name}`)
      assert.ok(audit.mainWidth > 300, `Main pane collapsed too small on ${res.name}: ${audit.mainWidth}`)
      assert.ok(audit.apiCount >= 1, `Demo workspace APIs missing on ${res.name}`)
      assert.ok(!audit.lsDump.includes(sidecarToken), 'Sidecar token leaked to localStorage!')
      assert.ok(!audit.ssDump.includes(sidecarToken), 'Sidecar token leaked to sessionStorage!')
    }
  }

  // Interactive & real sidecar functional workflow check at 1280x720
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="mock-template-tab"]')
  const initialStubs = await page.$$eval('.stub-pill', (els) => els.length)
  assert.ok(initialStubs >= 1, 'Selected demo API should render its stub pills in MockTemplateTab')

  // 1) Create a new API endpoint via WorkspaceTree dialog
  await page.click('[data-testid="create-api-btn"]')
  await page.waitForSelector('[data-testid="create-api-path"]', { timeout: 5000 })
  await page.fill('[data-testid="create-api-path"]', '/api/v1/e2e-ping')
  await page.fill('[data-testid="create-api-name"]', 'E2E Ping')
  await page.click('[data-testid="create-api-submit"]')
  await page.waitForSelector('[data-testid^="api-node-get-api-v1-e2e-ping-"]', { timeout: 8000 })

  // 2) Create a second workspace with blank folder_path & free port -> switch projects -> start service-2
  const freeMockPort = await getFreePort()
  await page.click('[data-testid="new-workspace-btn"]')
  await page.waitForSelector('[data-testid="create-ws-name"]', { timeout: 5000 })
  await page.fill('[data-testid="create-ws-name"]', 'Second Project')
  await page.fill('[data-testid="create-ws-port"] input', String(freeMockPort))
  await page.click('[data-testid="create-ws-submit"]')
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid^="service-pill-"]').length >= 2,
    { timeout: 8000 },
  )
  // Switch back to first service pill by clicking it
  await page.click('[data-testid="service-pill-1"] button.pill-main')
  await page.waitForSelector('[data-testid^="api-node-get-api-v1-e2e-ping-"]', { timeout: 8000 })

  // 3) Import real multi-line Chrome cURL command via CurlImportModal
  await page.click('[data-testid="curl-import-btn"]')
  await page.waitForSelector('[data-testid="curl-import-input"]', { timeout: 5000 })
  await page.fill(
    '[data-testid="curl-import-input"]',
    "curl --url 'https://mcs.zijieapi.com/list' \\\n  -H 'content-type: application/json; charset=UTF-8' \\\n  --data-raw '[{\"events\":[{\"event\":\"abtest_exposure\"}]}]'",
  )
  await page.click('[data-testid="curl-import-submit"]')
  await page.waitForSelector('[data-testid^="api-node-post-list-"]', { timeout: 8000 })

  // 4) Start mock service-2 (bound to guaranteed freeMockPort) from TopServiceBar toggle button
  await page.click('[data-testid="service-toggle-2"]')
  await page.waitForSelector('[data-testid="service-pill-2"] .status-dot.is-running', { timeout: 8000 })

  await page.click('[data-testid="command-palette-trigger"]')
  await page.waitForSelector('[data-testid="command-palette-modal"]')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-testid="command-palette-modal"]', { state: 'detached' })

  await page.click('[data-testid="toggle-traffic-btn"]')
  await page.waitForSelector('[data-testid="traffic-drawer"]')
  const drawerHeight = await page.$eval('[data-testid="traffic-drawer"]', (el) => el.getBoundingClientRect().height)
  assert.ok(drawerHeight >= 140, `Drawer failed to expand cleanly: ${drawerHeight}`)

  await page.click('[data-testid="nav-btn-logs"]')
  await page.waitForSelector('[data-testid="logs-view"]')
  await page.click('[data-testid="nav-btn-settings"]')
  await page.waitForSelector('[data-testid="settings-view"]')
  await page.click('[data-testid="nav-btn-debug"]')
  await page.waitForSelector('[data-testid="quick-debug-view"]')

  const beforeTheme = await page.evaluate(() => document.documentElement.dataset.theme)
  await page.click('[data-testid="theme-toggle-btn"]')
  const afterTheme = await page.evaluate(() => document.documentElement.dataset.theme)
  assert.notEqual(afterTheme, beforeTheme, 'Theme toggle button did not flip theme')

  assert.deepEqual(consoleErrors, [], `Console errors observed: ${consoleErrors.join('; ')}`)
  assert.deepEqual(pageErrors, [], `Page errors observed: ${pageErrors.join('; ')}`)

  console.log('PLAYWRIGHT_5X2_AUDIT_OK: 10/10 viewport-theme combinations + interactive flows verified cleanly.')
} finally {
  if (browser) await browser.close()
  if (viteProc) viteProc.kill('SIGTERM')
  sidecarProc.kill('SIGTERM')
  fs.rmSync(tempDataDir, { recursive: true, force: true })
}

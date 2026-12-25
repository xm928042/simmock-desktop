import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_WORKSPACE_DIR_NAME,
  extractExistingWorkspacePath,
  formatDisplayPath,
  getDirectParentDir,
  normalizePathForCompare,
  pathEndsWithDirName,
  resolveWorkspaceDataDirPreview,
  sanitizeWorkspaceDirName,
} from '../src/utils/workspacePath.ts'

test('workspacePath: sanitizeWorkspaceDirName handles unicode, illegal chars, fallback, and reserved names', () => {
  assert.equal(sanitizeWorkspaceDirName('Desktop-test', 'desktop-test'), 'Desktop-test')
  assert.equal(sanitizeWorkspaceDirName('  订单服务. ', 'order-service'), '订单服务')
  assert.equal(sanitizeWorkspaceDirName('order/service:alpha*?', 'order'), 'order-service-alpha--')
  assert.equal(sanitizeWorkspaceDirName('..', 'fallback-code'), 'fallback-code')
  assert.equal(sanitizeWorkspaceDirName('   ...  ', '   '), DEFAULT_WORKSPACE_DIR_NAME)
  assert.equal(sanitizeWorkspaceDirName('CON', 'c'), 'CON-workspace')
  assert.equal(sanitizeWorkspaceDirName('aux.txt', 'a'), 'aux.txt-workspace')
  assert.equal(sanitizeWorkspaceDirName('lpt9', 'l'), 'lpt9-workspace')
  assert.equal(Array.from(sanitizeWorkspaceDirName('a'.repeat(120), 'long')).length, 80)
})

test('workspacePath: pathEndsWithDirName matches ASCII case-insensitively and ignores trailing slashes', () => {
  assert.equal(pathEndsWithDirName('/repos/Desktop-test', 'Desktop-test'), true)
  assert.equal(pathEndsWithDirName('/repos/Desktop-test/', 'desktop-test'), true)
  assert.equal(pathEndsWithDirName('/repos/Desktop-test/.', 'DESKTOP-TEST'), true)
  assert.equal(pathEndsWithDirName('C:\\repos\\Orders\\', 'orders'), true)
  assert.equal(pathEndsWithDirName('/repos/Orders/sub', 'Orders'), false)
  assert.equal(pathEndsWithDirName('/repos/Orders', ''), false)
})

test('workspacePath: resolveWorkspaceDataDirPreview builds <parent>/<name> without nesting', () => {
  assert.equal(resolveWorkspaceDataDirPreview('', 'Orders', 'orders'), '')
  assert.equal(resolveWorkspaceDataDirPreview('/repos', '', ''), '')
  assert.equal(resolveWorkspaceDataDirPreview('/repos', '   ', 'orders-api'), '/repos/orders-api')
  assert.equal(resolveWorkspaceDataDirPreview('/repos', '订单中心', 'orders'), '/repos/订单中心')
  assert.equal(resolveWorkspaceDataDirPreview('/repos/', 'Desktop-test', 'dt'), '/repos/Desktop-test')
  assert.equal(resolveWorkspaceDataDirPreview('/repos/Desktop-test', 'Desktop-test', 'dt'), '/repos/Desktop-test')
  assert.equal(resolveWorkspaceDataDirPreview('/repos/Desktop-test/.', 'desktop-test', 'dt'), '/repos/Desktop-test')
  assert.equal(resolveWorkspaceDataDirPreview('/', 'Alpha', 'alpha'), '/Alpha')
  assert.equal(resolveWorkspaceDataDirPreview('C:\\', 'Alpha', 'alpha'), 'C:\\Alpha')
  assert.equal(resolveWorkspaceDataDirPreview('C:\\work\\apps\\', 'Billing', 'billing'), 'C:\\work\\apps\\Billing')
  assert.equal(resolveWorkspaceDataDirPreview('C:\\work\\apps\\Billing\\', 'Billing', 'billing'), 'C:\\work\\apps\\Billing')
})

test('workspacePath: getDirectParentDir extracts direct parent for POSIX and Windows paths', () => {
  assert.equal(getDirectParentDir('/demo/workspaces/Payments'), '/demo/workspaces')
  assert.equal(getDirectParentDir('/demo/workspaces/Payments/'), '/demo/workspaces')
  assert.equal(getDirectParentDir('/Payments'), '/')
  assert.equal(getDirectParentDir('/'), '')
  assert.equal(getDirectParentDir('C:\\work\\Payments'), 'C:\\work')
  assert.equal(getDirectParentDir('C:\\Payments'), 'C:\\')
  assert.equal(getDirectParentDir('C:\\'), '')
  assert.equal(getDirectParentDir('bare'), '')
})

test('workspacePath: normalizePathForCompare trims trailing slashes and dot segments while keeping roots', () => {
  assert.equal(normalizePathForCompare('  /repos/Desktop-test/  '), '/repos/Desktop-test')
  assert.equal(normalizePathForCompare('/repos/Desktop-test/.'), '/repos/Desktop-test')
  assert.equal(normalizePathForCompare('/'), '/')
  assert.equal(normalizePathForCompare('///'), '/')
  assert.equal(normalizePathForCompare('C:\\'), 'C:\\')
  assert.equal(normalizePathForCompare('C:\\work\\Payments\\'), 'C:\\work\\Payments')
  assert.equal(normalizePathForCompare('   '), '')
})

test('workspacePath: extractExistingWorkspacePath extracts path on already-exists conflict only', () => {
  assert.equal(
    extractExistingWorkspacePath(
      {
        code: 'desktop.workspace_already_exists',
        message_zh: '目录 `/Users/demo/Desktop-test` 已存在 `simmock.project.json`，请改用打开工作区',
        message_en: 'Directory `/Users/demo/Desktop-test` already contains `simmock.project.json`; open it instead',
      },
      '/fallback/dir',
    ),
    '/Users/demo/Desktop-test',
  )
  assert.equal(
    extractExistingWorkspacePath(
      {
        code: 'desktop.workspace_already_exists',
        message_zh: '目录 `/Users/demo/订单中心` 已存在 `simmock.project.json`，请改用打开工作区',
      },
      '/fallback/dir',
    ),
    '/Users/demo/订单中心',
  )
  assert.equal(
    extractExistingWorkspacePath(
      {
        code: 'desktop.workspace_already_exists',
        message_en: 'Directory `/Users/demo/App` already contains `simmock.project.json`; open it instead',
      },
      '/fallback/dir',
    ),
    '/Users/demo/App',
  )
  assert.equal(
    extractExistingWorkspacePath(
      {
        code: 'desktop.workspace_already_exists',
        message_zh: '目录已存在 simmock.project.json',
      },
      '  /fallback/dir  ',
    ),
    '/fallback/dir',
  )
  assert.equal(
    extractExistingWorkspacePath(
      {
        code: 'desktop.invalid_workspace_path',
        message_en: 'Invalid `/tmp/nope`',
      },
      '/fallback/dir',
    ),
    '',
  )
  assert.equal(extractExistingWorkspacePath(null, '/fallback/dir'), '')

  const modalPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../src/components/modals/CreateWorkspaceModal.vue',
  )
  const modalSource = fs.readFileSync(modalPath, 'utf8')
  assert.ok(modalSource.includes('data-testid="create-ws-open-existing-btn"'))
  assert.ok(!modalSource.includes('data-testid="create-ws-open-folder-btn"'))
  assert.ok(modalSource.includes('data-testid="create-ws-autofill-notice"'))
  assert.ok(modalSource.includes('data-testid="create-ws-target-conflict"'))
  assert.ok(modalSource.includes('data-testid="create-ws-open-conflict-btn"'))
  assert.ok(modalSource.includes('data-testid="create-ws-submit-btn"'))
  assert.ok(modalSource.includes('workspaceInspectFolder'))
  assert.ok(modalSource.includes('extractExistingWorkspacePath'))
})

test('workspacePath: formatDisplayPath strips Windows verbatim prefixes cleanly', () => {
  assert.equal(formatDisplayPath(''), '')
  assert.equal(formatDisplayPath('\\\\?\\C:\\Users\\demo\\test'), 'C:\\Users\\demo\\test')
  assert.equal(formatDisplayPath('\\\\?\\d:/work/api'), 'd:/work/api')
  assert.equal(formatDisplayPath('\\\\?\\UNC\\server\\share\\proj'), '\\\\server\\share\\proj')
  assert.equal(formatDisplayPath('/Users/demo/SimMock'), '/Users/demo/SimMock')
  assert.equal(formatDisplayPath('C:\\Users\\demo\\test'), 'C:\\Users\\demo\\test')
})

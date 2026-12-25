export const DEFAULT_WORKSPACE_DIR_NAME = 'simmock-workspace'
const MAX_WORKSPACE_DIR_LEN = 80

const WINDOWS_RESERVED_DEVICES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
])

function isWindowsReservedDeviceName(name: string): boolean {
  const dotIdx = name.indexOf('.')
  const stem = (dotIdx >= 0 ? name.slice(0, dotIdx) : name).trimEnd()
  return WINDOWS_RESERVED_DEVICES.has(stem.toUpperCase())
}

function isIllegalDirChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
    return true
  }
  return ch === '/' || ch === '\\' || ch === ':' || ch === '*' || ch === '?' || ch === '"' || ch === '<' || ch === '>' || ch === '|'
}

function trimTrailingSpaceOrDot(input: string): string {
  let end = input.length
  while (end > 0) {
    const ch = input[end - 1]
    if (ch === '.' || /\s/.test(ch)) {
      end -= 1
    } else {
      break
    }
  }
  return input.slice(0, end)
}

function sanitizeSingleDirName(raw: string): string | null {
  let out = ''
  for (const ch of raw) {
    out += isIllegalDirChar(ch) ? '-' : ch
  }
  const cleaned = trimTrailingSpaceOrDot(out.trimStart())
  if (!cleaned || /^\.+$/.test(cleaned)) {
    return null
  }
  const truncated = Array.from(cleaned).slice(0, MAX_WORKSPACE_DIR_LEN).join('')
  const finalName = trimTrailingSpaceOrDot(truncated).trimStart()
  if (!finalName || /^\.+$/.test(finalName)) {
    return null
  }
  if (isWindowsReservedDeviceName(finalName)) {
    return `${finalName}-workspace`
  }
  return finalName
}

export function sanitizeWorkspaceDirName(workspaceName: string, projectCode = ''): string {
  return (
    sanitizeSingleDirName(workspaceName) ??
    sanitizeSingleDirName(projectCode) ??
    DEFAULT_WORKSPACE_DIR_NAME
  )
}

function splitPathParts(rawPath: string): {
  trimmed: string
  separator: '/' | '\\'
  segments: string[]
  isDriveRoot: boolean
  isPosixRoot: boolean
} {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return {
      trimmed: '',
      separator: '/',
      segments: [],
      isDriveRoot: false,
      isPosixRoot: false,
    }
  }
  const hasBackslash = trimmed.includes('\\')
  const separator: '/' | '\\' = hasBackslash ? '\\' : '/'
  const normalized = trimmed.replace(/[\\/]+/g, '/')
  const isPosixRoot = normalized === '/'
  const isDriveRoot = /^[a-zA-Z]:\/?$/.test(normalized)
  const withoutTrailing =
    isPosixRoot || isDriveRoot ? normalized : normalized.replace(/\/+$/, '')
  const segments = withoutTrailing.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  return {
    trimmed,
    separator,
    segments,
    isDriveRoot,
    isPosixRoot,
  }
}

function stripTrailingSeparatorsAndDots(rawPath: string): string {
  let cleaned = rawPath.trim().replace(/[\\/]+$/, '')
  while (cleaned.endsWith('/.') || cleaned.endsWith('\\.')) {
    const candidate = cleaned.slice(0, -2)
    if (!candidate) break
    cleaned = candidate.replace(/[\\/]+$/, '')
  }
  return cleaned
}

export function pathEndsWithDirName(rawPath: string, dirName: string): boolean {
  const target = dirName.trim().toLowerCase()
  if (!target) {
    return false
  }
  const { segments } = splitPathParts(rawPath)
  if (segments.length === 0) {
    return false
  }
  return segments[segments.length - 1].toLowerCase() === target
}

export function resolveWorkspaceDataDirPreview(
  rawPath: string,
  workspaceName: string,
  projectCode = '',
): string {
  const { trimmed, separator, isDriveRoot, isPosixRoot } = splitPathParts(rawPath)
  if (!trimmed) {
    return ''
  }
  if (!workspaceName.trim() && !projectCode.trim()) {
    return ''
  }

  const dirName = sanitizeWorkspaceDirName(workspaceName, projectCode)
  if (isPosixRoot) {
    return `/${dirName}`
  }
  if (isDriveRoot) {
    const drive = trimmed.slice(0, 2)
    return `${drive}${separator}${dirName}`
  }

  const cleaned = stripTrailingSeparatorsAndDots(trimmed)
  if (!cleaned) {
    return `/${dirName}`
  }
  if (/^[a-zA-Z]:$/.test(cleaned)) {
    return `${cleaned}${separator}${dirName}`
  }
  if (pathEndsWithDirName(cleaned, dirName)) {
    return cleaned
  }
  return `${cleaned}${separator}${dirName}`
}

export function normalizePathForCompare(rawPath: string): string {
  const { trimmed, separator, isDriveRoot, isPosixRoot } = splitPathParts(rawPath)
  if (!trimmed) {
    return ''
  }
  if (isPosixRoot) {
    return '/'
  }
  if (isDriveRoot) {
    return `${trimmed.slice(0, 2)}${separator}`
  }
  const cleaned = stripTrailingSeparatorsAndDots(trimmed)
  if (!cleaned) {
    return '/'
  }
  if (/^[a-zA-Z]:$/.test(cleaned)) {
    return `${cleaned}${separator}`
  }
  return cleaned
}

export function getDirectParentDir(rawPath: string): string {
  const { trimmed, separator, isDriveRoot, isPosixRoot } = splitPathParts(rawPath)
  if (!trimmed || isPosixRoot || isDriveRoot) {
    return ''
  }
  const cleaned = stripTrailingSeparatorsAndDots(trimmed)
  if (!cleaned || /^[a-zA-Z]:$/.test(cleaned)) {
    return ''
  }
  const lastSep = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  if (lastSep < 0) {
    return ''
  }
  if (lastSep === 0) {
    return '/'
  }
  const parent = cleaned.slice(0, lastSep)
  if (/^[a-zA-Z]:$/.test(parent)) {
    return `${parent}${separator}`
  }
  return parent.replace(/[\\/]+$/, '')
}

export function extractExistingWorkspacePath(
  err: { code?: string; message_zh?: string; message_en?: string } | null | undefined,
  fallbackPath: string,
): string {
  if (!err || err.code !== 'desktop.workspace_already_exists') {
    return ''
  }
  for (const rawMsg of [err.message_zh, err.message_en]) {
    if (!rawMsg) continue
    for (const match of rawMsg.matchAll(/`([^`]+)`/g)) {
      const candidate = match[1]?.trim() ?? ''
      if (candidate && candidate !== 'simmock.project.json') {
        return candidate
      }
    }
  }
  return fallbackPath.trim()
}

export function formatDisplayPath(rawPath: string): string {
  if (!rawPath) return ''
  if (/^\\\\\?\\UNC\\/i.test(rawPath)) {
    return `\\\\${rawPath.slice(8)}`
  }
  if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(rawPath)) {
    return rawPath.slice(4)
  }
  return rawPath
}

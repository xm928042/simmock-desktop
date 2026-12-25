import {
  DEFAULT_CODE_SNIPPET_OPTIONS,
  isValidSnippetTargetForGroup,
  type CodeSnippetIndent,
  type CodeSnippetOptions,
  type SnippetProtocolGroup,
} from './codeSnippetGen.ts'

export const CODE_SNIPPET_PREFS_STORAGE_KEY = 'simmock.codeSnippet.prefs'

export interface CodeSnippetPrefs {
  selectedTargetByGroup: Record<SnippetProtocolGroup, string>
  options: CodeSnippetOptions
  wordWrap: 'on' | 'off'
}

export function createDefaultCodeSnippetPrefs(): CodeSnippetPrefs {
  return {
    selectedTargetByGroup: {
      http: 'curl_bash',
      websocket: 'ws_websocat',
      grpc: 'grpc_grpcurl',
    },
    options: { ...DEFAULT_CODE_SNIPPET_OPTIONS },
    wordWrap: 'on',
  }
}

function isValidIndent(val: unknown): val is CodeSnippetIndent {
  return val === '2spaces' || val === '4spaces' || val === 'tab'
}

function sanitizePrefs(raw: unknown): CodeSnippetPrefs {
  const defaults = createDefaultCodeSnippetPrefs()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults
  }
  const obj = raw as Record<string, unknown>
  const targetsRaw = obj.selectedTargetByGroup
  if (targetsRaw && typeof targetsRaw === 'object' && !Array.isArray(targetsRaw)) {
    const t = targetsRaw as Record<string, unknown>
    for (const group of ['http', 'websocket', 'grpc'] as const) {
      const candidate = t[group]
      if (typeof candidate === 'string' && isValidSnippetTargetForGroup(candidate, group)) {
        defaults.selectedTargetByGroup[group] = candidate
      }
    }
  }
  const optsRaw = obj.options
  if (optsRaw && typeof optsRaw === 'object' && !Array.isArray(optsRaw)) {
    const o = optsRaw as Record<string, unknown>
    if (typeof o.multiline === 'boolean') defaults.options.multiline = o.multiline
    if (isValidIndent(o.indent)) defaults.options.indent = o.indent
    if (typeof o.followRedirects === 'boolean') defaults.options.followRedirects = o.followRedirects
    if (typeof o.includeTimeout === 'boolean') defaults.options.includeTimeout = o.includeTimeout
    if (typeof o.includeAutoHeaders === 'boolean') {
      defaults.options.includeAutoHeaders = o.includeAutoHeaders
    }
    if (typeof o.trimBody === 'boolean') defaults.options.trimBody = o.trimBody
    if (typeof o.resolveVariables === 'boolean') {
      defaults.options.resolveVariables = o.resolveVariables
    }
  }
  if (obj.wordWrap === 'on' || obj.wordWrap === 'off') {
    defaults.wordWrap = obj.wordWrap
  }
  return defaults
}

export function loadCodeSnippetPrefs(storage?: Pick<Storage, 'getItem'>): CodeSnippetPrefs {
  const targetStorage = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!targetStorage) return createDefaultCodeSnippetPrefs()
  try {
    const raw = targetStorage.getItem(CODE_SNIPPET_PREFS_STORAGE_KEY)
    if (!raw) return createDefaultCodeSnippetPrefs()
    return sanitizePrefs(JSON.parse(raw))
  } catch {
    return createDefaultCodeSnippetPrefs()
  }
}

export function saveCodeSnippetPrefs(
  prefs: CodeSnippetPrefs,
  storage?: Pick<Storage, 'setItem'>,
): void {
  const targetStorage = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!targetStorage) return
  try {
    const safe = sanitizePrefs(prefs)
    targetStorage.setItem(CODE_SNIPPET_PREFS_STORAGE_KEY, JSON.stringify(safe))
  } catch {
    // Ignore storage quota or restricted WebView errors.
  }
}

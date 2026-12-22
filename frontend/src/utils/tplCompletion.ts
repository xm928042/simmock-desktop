import { i18n } from '../i18n/index.ts'

const tr = (key: string, named?: Record<string, unknown>): string =>
  i18n.global.t(key, named ?? {}) as string

export interface BankVarMeta {
  name: string
  description?: string | null
  source?: string | null
  isSecret?: boolean
}

export interface EnvVarMeta {
  key: string
  envName?: string
  description?: string | null
  isSecret?: boolean
}

export interface PlainRange {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

export type SeedKind = 'Function' | 'Field' | 'Variable'

export interface CompletionSeed {
  label: string
  kind: SeedKind
  insertText: string
  detail?: string
  documentation?: string
  filterText?: string
  sortText?: string
}

export const GLOBAL_VAR_PREFIX = 'vars.global.'
export const INTERFACE_VAR_PREFIX = 'vars.interface.'
export const VARS_NAMESPACES = ['interface', 'global'] as const
export type VarsNamespace = (typeof VARS_NAMESPACES)[number]

export type VarsMatch =
  | { level: 'namespace'; typed: string }
  | { level: 'members'; ns: VarsNamespace; typed: string }

function trailingTokenAt(inner: string): { token: string; start: number } {
  const m = /([a-zA-Z_][a-zA-Z0-9_.]*)$/.exec(inner)
  return m ? { token: m[1], start: m.index } : { token: '', start: -1 }
}

function isIdentFragment(s: string): boolean {
  return s === '' || /^[a-zA-Z0-9_]*$/.test(s)
}

export function matchVarsPrefix(inner: string): VarsMatch | null {
  const { token, start } = trailingTokenAt(inner)
  if (!/^vars(\.|$)/.test(token)) return null
  if (start > 0 && inner[start - 1] === '.') return null

  const rest = token.slice(4)
  for (const ns of VARS_NAMESPACES) {
    const marker = `.${ns}`
    if (!rest.startsWith(marker)) continue
    const tail = rest.slice(marker.length)
    if (tail === '') {
      return { level: 'namespace', typed: ns }
    }
    if (tail[0] !== '.') {
      return { level: 'namespace', typed: rest.slice(1) }
    }
    const typed = tail.slice(1)
    if (!isIdentFragment(typed)) return null
    return { level: 'members', ns, typed }
  }

  const typed = rest.startsWith('.') ? rest.slice(1) : rest
  if (!isIdentFragment(typed)) return null
  return { level: 'namespace', typed }
}

const NS_DOC: Record<VarsNamespace, { detailKey: string; documentationKey: string }> = {
  interface: {
    detailKey: 'tplCompletion.nsInterfaceDetail',
    documentationKey: 'tplCompletion.nsInterfaceDoc',
  },
  global: {
    detailKey: 'tplCompletion.nsGlobalDetail',
    documentationKey: 'tplCompletion.nsGlobalDoc',
  },
}

export function buildVarsNamespaceSeeds(token: string): CompletionSeed[] {
  return VARS_NAMESPACES.map((ns) => ({
    label: ns,
    kind: 'Field' as const,
    insertText: token === 'vars' ? `.${ns}` : ns,
    detail: tr(NS_DOC[ns].detailKey),
    documentation: tr(NS_DOC[ns].documentationKey),
    filterText: ns,
    sortText: ns === 'interface' ? '0_interface' : '1_global',
  }))
}

export function buildEnvVarSeeds(
  vars: EnvVarMeta[],
  typed: string,
  token = 'vars.',
): CompletionSeed[] {
  const out: CompletionSeed[] = []
  const typedLower = typed.toLowerCase()
  const needsDot = token === 'vars'
  for (const v of vars) {
    if (typedLower && !v.key.toLowerCase().startsWith(typedLower)) continue
    const detail = v.isSecret
      ? tr('varSuggest.secretMasked')
      : (v.description?.trim() || (v.envName ? tr('varSuggest.envSource', { name: v.envName }) : tr('varSuggest.badgeEnv')))
    out.push({
      label: v.key,
      kind: 'Variable',
      insertText: needsDot ? `.${v.key}` : v.key,
      detail,
      filterText: v.key,
      sortText: `0_env_${v.key}`,
    })
  }
  return out
}

export function buildDirectGlobalVarSeeds(
  vars: BankVarMeta[],
  typed: string,
  token = 'vars.',
  excludeKeys?: Set<string>,
): CompletionSeed[] {
  const out: CompletionSeed[] = []
  const typedLower = typed.toLowerCase()
  const needsDot = token === 'vars'
  for (const v of vars) {
    if (excludeKeys?.has(v.name)) continue
    if (typedLower && !v.name.toLowerCase().startsWith(typedLower)) continue
    const desc = v.isSecret ? tr('varSuggest.secretMasked') : v.description?.trim()
    out.push({
      label: v.name,
      kind: 'Variable',
      insertText: needsDot ? `.${v.name}` : v.name,
      detail:
        desc ||
        (v.source === 'auto'
          ? tr('tplCompletion.globalFromWriteback')
          : tr('tplCompletion.globalPlain')),
      documentation: v.isSecret ? undefined : (desc || undefined),
      filterText: v.name,
      sortText: `1_global_${v.name}`,
    })
  }
  return out
}

/**
 * Builds root-level `${...}` variable suggestions so users see env/interface/global
 * variables immediately upon typing `${` without having to type `vars.` first.
 */
export function buildRootTemplateVarSeeds(
  envVars: EnvVarMeta[],
  globalVars: BankVarMeta[],
  interfaceCaps: string[],
  typed: string,
): CompletionSeed[] {
  const out: CompletionSeed[] = []
  const seen = new Set<string>()
  const needle = (typed || '').toLowerCase()

  const matches = (candidate: string): boolean =>
    !needle || candidate.toLowerCase().includes(needle)

  for (const v of envVars) {
    const expr = `vars.${v.key}`
    if (seen.has(expr) || !matches(expr)) continue
    seen.add(expr)
    out.push({
      label: expr,
      kind: 'Variable',
      insertText: expr,
      detail: v.isSecret
        ? tr('varSuggest.secretMasked')
        : (v.description?.trim() || (v.envName ? tr('varSuggest.envSource', { name: v.envName }) : tr('varSuggest.badgeEnv'))),
      filterText: expr,
      sortText: `00_${v.key}`,
    })
  }

  for (const name of interfaceCaps) {
    const expr = `vars.interface.${name}`
    if (seen.has(expr) || !matches(expr)) continue
    seen.add(expr)
    out.push({
      label: expr,
      kind: 'Variable',
      insertText: expr,
      detail: tr('tplCompletion.ifaceVarDetail'),
      filterText: expr,
      sortText: `01_${name}`,
    })
  }

  for (const v of globalVars) {
    const desc = v.isSecret
      ? tr('varSuggest.secretMasked')
      : (v.description?.trim() || tr('tplCompletion.globalPlain'))
    const directExpr = `vars.${v.name}`
    if (!seen.has(directExpr) && matches(directExpr)) {
      seen.add(directExpr)
      out.push({
        label: directExpr,
        kind: 'Variable',
        insertText: directExpr,
        detail: desc,
        filterText: directExpr,
        sortText: `02_a_${v.name}`,
      })
    }
    const nsExpr = `vars.global.${v.name}`
    if (!seen.has(nsExpr) && matches(nsExpr)) {
      seen.add(nsExpr)
      out.push({
        label: nsExpr,
        kind: 'Variable',
        insertText: nsExpr,
        detail: desc,
        filterText: nsExpr,
        sortText: `02_b_${v.name}`,
      })
    }
  }

  return out
}

export function buildInterfaceVarSeeds(caps: string[], typed: string): CompletionSeed[] {
  const out: CompletionSeed[] = []
  for (const name of caps) {
    if (typed && !name.startsWith(typed)) continue
    out.push({
      label: name,
      kind: 'Variable' as const,
      insertText: name,
      detail: tr('tplCompletion.ifaceVarDetail'),
      filterText: name,
      sortText: `0_${name}`,
    })
  }
  return out
}

export function buildGlobalVarSeeds(vars: BankVarMeta[], typed: string): CompletionSeed[] {
  const out: CompletionSeed[] = []
  for (const v of vars) {
    if (typed && !v.name.startsWith(typed)) continue
    const desc = v.description?.trim()
    out.push({
      label: v.name,
      kind: 'Variable',
      insertText: v.name,
      detail:
        desc ||
        (v.source === 'auto'
          ? tr('tplCompletion.globalFromWriteback')
          : tr('tplCompletion.globalPlain')),
      documentation: desc || undefined,
      filterText: v.name,
      sortText: `${v.source === 'auto' ? '1' : '0'}_${v.name}`,
    })
  }
  out.sort((a, b) => {
    const x = a.sortText ?? ''
    const y = b.sortText ?? ''
    return x < y ? -1 : x > y ? 1 : 0
  })
  return out
}

export function memberExprAt(inner: string): string {
  const m = /([a-zA-Z_$][\w$]*(?:\.[\w$]*)*)$/.exec(inner)
  return m ? m[1] : ''
}

export function typedReplaceRange(lineNumber: number, column: number, typed: string): PlainRange {
  const startColumn = Math.max(1, column - typed.length)
  return {
    startLineNumber: lineNumber,
    startColumn,
    endLineNumber: lineNumber,
    endColumn: column,
  }
}

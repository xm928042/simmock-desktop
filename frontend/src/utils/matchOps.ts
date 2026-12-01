import { i18n } from '../i18n/index.ts'

const tr = (key: string, named?: Record<string, unknown>): string =>
  i18n.global.t(key, named ?? {}) as string

export interface MatchCond {
  _key: string
  key: string
  operator: string
  value: string
  caseInsensitive?: boolean
  enabled?: boolean
}

export function countEnabledConds(rows: MatchCond[]): number {
  return rows.filter((r) => !!r.key && r.enabled !== false).length
}

export const MATCH_OPERATOR_OPTIONS: { labelKey: string; value: string }[] = [
  { labelKey: 'matchOps.opEqualTo', value: 'equalTo' },
  { labelKey: 'matchOps.opNotEqual', value: 'notEqual' },
  { labelKey: 'matchOps.opContains', value: 'contains' },
  { labelKey: 'matchOps.opNotContains', value: 'notContains' },
  { labelKey: 'matchOps.opMatches', value: 'matches' },
  { labelKey: 'matchOps.opExists', value: 'exists' },
  { labelKey: 'matchOps.opAbsent', value: 'absent' },
]

export function localizedOperatorOptions(): { label: string; value: string }[] {
  return MATCH_OPERATOR_OPTIONS.map((o) => ({ label: tr(o.labelKey), value: o.value }))
}

export function operatorLabel(op: string | null | undefined): string {
  if (!op) return ''
  const found = MATCH_OPERATOR_OPTIONS.find((o) => o.value === op)
  return found ? tr(found.labelKey) : op
}

export function resolveOperatorOptions(
  options: { label: string; value: string }[],
  current: string,
): { label: string; value: string }[] {
  if (!current || options.some((o) => o.value === current)) return options
  return [...options, { label: tr('matchOps.unknownOp', { op: current }), value: current }]
}

export function matchValuePlaceholder(op: string): string {
  return tr(op === 'matches' ? 'matchOps.regexPlaceholder' : 'matchOps.valuePlaceholder')
}

const EXISTENCE_OPS: string[] = ['absent', 'exists']

export function showsCaseToggle(op: string): boolean {
  return !EXISTENCE_OPS.includes(op)
}

export function showsRegexTest(op: string): boolean {
  return op === 'matches'
}

export function showsValueInput(op: string): boolean {
  return !EXISTENCE_OPS.includes(op)
}

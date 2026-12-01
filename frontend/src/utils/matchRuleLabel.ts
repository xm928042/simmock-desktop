import { i18n } from '../i18n/index.ts'

const tr = (key: string): string => i18n.global.t(key) as string

export const MATCH_RULE_KEYS: Record<string, string> = {
  exact: 'logs.ruleExact',
  template: 'logs.ruleTemplate',
  contains: 'logs.ruleContains',
  regex: 'logs.ruleRegex',
  not_matched: 'logs.ruleNotMatched',
  not_found_api: 'logs.ruleNoApi',
  render_failed: 'logs.ruleRenderFailed',
  pre_steps_failed: 'logs.rulePreFailed',
  post_steps_failed: 'logs.rulePostFailed',
  project_disabled: 'logs.ruleProjectDisabled',
  fallback_error: 'logs.ruleFallbackError',
  fallback_upstream: 'logs.ruleFallbackUpstream',
  invalid_asset_body: 'logs.ruleInvalidAssetBody',
  route_reject: 'logs.ruleRouteReject',
}

export function matchRuleLabel(rule: string | null | undefined, empty = '—'): string {
  if (!rule) return empty
  const key = Object.prototype.hasOwnProperty.call(MATCH_RULE_KEYS, rule)
    ? MATCH_RULE_KEYS[rule]
    : undefined
  return key ? tr(key) : rule
}

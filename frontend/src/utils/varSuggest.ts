/**
 * Desktop adapter over the single-source `templateSuggestEngine.ts` (synced from `simmock-core`).
 *
 * Desktop intentionally includes flat `vars.<name>` and active environment variables
 * (`includeFlatVars: true, includeEnvVars: true`) alongside `vars.global.*` / `vars.interface.*`.
 */
import type { FunctionMeta } from './fnText.ts'
import {
  REQUEST_CONTEXT_PROPS,
  SCENE_CAPABILITIES,
  applyTemplateSuggestion,
  autoCloseTemplateBrace,
  computeTemplateSuggestions,
  findVarSpanAtOffset,
  resolveStaticSuggestions,
  resolveVarPreview as engineResolveVarPreview,
  scanVarSpans,
  typedTemplateFragment,
  type ResolvedVarPreview,
  type SceneCapabilities,
  type UnifiedSuggestionItem,
  type VarSpan,
  type VarSuggestBankEntry,
  type VarSuggestEnvEntry,
  type VarSuggestMode,
  type VarSuggestScene,
  type VarSuggestionKind,
} from './templateSuggestEngine.ts'

export {
  REQUEST_CONTEXT_PROPS,
  SCENE_CAPABILITIES,
  autoCloseTemplateBrace,
  findVarSpanAtOffset,
  resolveStaticSuggestions,
  scanVarSpans,
  typedTemplateFragment,
}

export type {
  ResolvedVarPreview,
  SceneCapabilities,
  VarSpan,
  VarSuggestBankEntry,
  VarSuggestEnvEntry,
  VarSuggestMode,
  VarSuggestScene,
  VarSuggestionKind,
}

export type VarSuggestionItem = UnifiedSuggestionItem

export interface VarSuggestContext {
  mode: VarSuggestMode
  scene?: VarSuggestScene
  envVars: VarSuggestEnvEntry[]
  globalVars: VarSuggestBankEntry[]
  interfaceVars: VarSuggestBankEntry[]
  functions: FunctionMeta[]
  locale?: string
}

/** Maps shared engine `varInput.*` i18n keys to Desktop's `varSuggest.*` namespace. */
export function translateEngineDetailKey(key: string): string {
  if (key.startsWith('varInput.')) {
    return `varSuggest.${key.slice('varInput.'.length)}`
  }
  return key
}

/**
 * Builds ranked completion candidates for the typed fragment inside `${...}` (or bare `$...`).
 */
export function buildVarSuggestions(typed: string, ctx: VarSuggestContext): VarSuggestionItem[] {
  const fragment = typed ?? ''
  return computeTemplateSuggestions({
    beforeCaret: `\${${fragment}`,
    mode: ctx.mode,
    scene: ctx.scene,
    includeFlatVars: true,
    includeEnvVars: true,
    envVars: ctx.envVars,
    globalVars: ctx.globalVars,
    interfaceVars: ctx.interfaceVars,
    functions: ctx.functions,
    locale: ctx.locale,
    templateSuggest: true,
    isMonaco: false,
  }).items
}

/**
 * Inserts a selected suggestion into plain input/textarea text, consuming adjacent `}` and
 * returning optional `selectEnd` when default arguments should be highlighted.
 */
export function insertSuggestion(
  text: string,
  caret: number,
  item: Pick<VarSuggestionItem, 'insertText' | 'hasArgs' | 'defaultArgs' | 'keepOpen'> | string,
  selectionEnd?: number,
): { text: string; caret: number; selectEnd?: number; reopenSuggest: boolean } {
  return applyTemplateSuggestion(text, caret, item, selectionEnd)
}

/**
 * Resolves metadata preview for a single `${inner}` expression without exposing secrets.
 */
export function resolveVarPreview(inner: string, ctx: VarSuggestContext): ResolvedVarPreview {
  return engineResolveVarPreview(inner, ctx)
}

export interface SuggestDetailPlacement {
  left: number
  top: number
  width: number
  placement: 'right' | 'left' | 'bottom' | 'top'
}

export function placeSuggestDetailCard(
  popup: { left: number; top: number; width: number; height: number },
  card: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 6,
  margin = 8,
): SuggestDetailPlacement {
  const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, max))
  const maxWidth = Math.max(180, Math.min(card.width, viewport.width - margin * 2))
  const clampedTop = clamp(popup.top, margin, Math.max(margin, viewport.height - card.height - margin))

  const rightLeft = popup.left + popup.width + gap
  if (rightLeft + maxWidth <= viewport.width - margin) {
    return {
      left: rightLeft,
      top: clampedTop,
      width: maxWidth,
      placement: 'right',
    }
  }

  const leftLeft = popup.left - gap - maxWidth
  if (leftLeft >= margin) {
    return {
      left: leftLeft,
      top: clampedTop,
      width: maxWidth,
      placement: 'left',
    }
  }

  const width = Math.min(Math.max(popup.width, maxWidth), viewport.width - margin * 2)
  const left = clamp(popup.left, margin, Math.max(margin, viewport.width - width - margin))

  const bottomTop = popup.top + popup.height + gap
  if (bottomTop + card.height <= viewport.height - margin) {
    return {
      left,
      top: bottomTop,
      width,
      placement: 'bottom',
    }
  }

  const topTop = popup.top - gap - card.height
  if (topTop >= margin) {
    return {
      left,
      top: topTop,
      width,
      placement: 'top',
    }
  }

  return {
    left,
    top: clamp(viewport.height - card.height - margin, margin, Math.max(margin, viewport.height - margin)),
    width,
    placement: 'bottom',
  }
}

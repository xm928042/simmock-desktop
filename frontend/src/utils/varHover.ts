/**
 * Pixel-accurate `${...}` hover hit-testing shared by Desktop `VarInput` and `VarTextArea`.
 *
 * Reuses `scanVarSpans` from the single-source `templateSuggestEngine.ts` (zero duplicate lexer).
 */
import { scanVarSpans, type VarSpan } from './templateSuggestEngine.ts'

export interface HoverPoint {
  clientX: number
  clientY: number
}

function canMeasure(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
}

function measureContext(style: CSSStyleDeclaration): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null
  const font =
    style.font && style.font.trim()
      ? style.font
      : [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily]
          .filter(Boolean)
          .join(' ')
  if (!font || !font.trim()) return null
  try {
    const ctx = document.createElement('canvas').getContext('2d')
    if (!ctx) return null
    ctx.font = font
    return ctx
  } catch {
    return null
  }
}

function px(v: string | null | undefined): number {
  const n = parseFloat(v ?? '')
  return Number.isFinite(n) ? n : 0
}

/**
 * Maps a mouse viewport coordinate to a character offset inside an `<input>` or `<textarea>`.
 * Returns `null` when outside the content box or when measurement is unreliable (soft-wrap, tabs).
 */
export function charOffsetAt(
  el: HTMLInputElement | HTMLTextAreaElement,
  ev: HoverPoint,
): number | null {
  if (!canMeasure(el)) return null
  const style = window.getComputedStyle(el)
  if (!style) return null

  const text = el.value ?? ''
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null

  const padL = px(style.paddingLeft)
  const padR = px(style.paddingRight)
  const padT = px(style.paddingTop)
  const padB = px(style.paddingBottom)
  const borderL = px(style.borderLeftWidth)
  const borderT = px(style.borderTopWidth)
  const letterSpacing = style.letterSpacing === 'normal' ? 0 : px(style.letterSpacing)
  if (style.letterSpacing !== 'normal' && !Number.isFinite(parseFloat(style.letterSpacing))) {
    return null
  }

  const contentW = el.clientWidth - padL - padR
  const contentH = el.clientHeight - padT - padB
  if (contentW <= 0 || contentH <= 0) return null
  const scrollH = (el.scrollHeight || 0) - padT - padB
  const maxY = Math.max(contentH, scrollH)

  const x = ev.clientX - rect.left - borderL - padL + el.scrollLeft
  const y = ev.clientY - rect.top - borderT - padT + el.scrollTop
  if (x < 0 || y < 0 || y > maxY) return null

  const ctx = measureContext(style)
  if (!ctx) return null
  const widthOf = (s: string): number => ctx.measureText(s).width + letterSpacing * s.length

  const isTextarea = el instanceof HTMLTextAreaElement
  let lineStart = 0
  let lineEnd = text.length

  if (isTextarea) {
    const lineHeight = px(style.lineHeight)
    if (lineHeight <= 0) return null
    const visualRow = Math.floor(y / lineHeight)
    const lines = text.split('\n')
    let rowCursor = 0
    let targetLine = -1
    for (let i = 0; i < lines.length; i += 1) {
      const lineWidth = widthOf(lines[i])
      const rows = Math.max(1, Math.ceil((lineWidth - 0.01) / contentW))
      if (visualRow < rowCursor + rows) {
        if (rows > 1) return null
        targetLine = i
        break
      }
      rowCursor += rows
    }
    if (targetLine < 0) return null
    for (let i = 0; i < targetLine; i += 1) lineStart += lines[i].length + 1
    lineEnd = lineStart + lines[targetLine].length
  }

  const line = text.slice(lineStart, lineEnd)
  if (line.includes('\t')) return null

  for (let i = 0; i < line.length; i += 1) {
    if (x <= widthOf(line.slice(0, i + 1))) return lineStart + i
  }
  return lineEnd
}

export function spanAtOffset(text: string, offset: number): VarSpan | null {
  if (!text || !Number.isFinite(offset) || offset < 0 || offset > text.length) return null
  for (const span of scanVarSpans(text)) {
    if (offset >= span.open && offset < span.end) return span
  }
  return null
}

export function placeHoverCard(
  clientX: number,
  clientY: number,
  viewportW: number,
  viewportH: number,
  cardWidth = 340,
  cardHeight = 48,
): { left: number; top: number } {
  const gap = 12
  const margin = 8
  const maxLeft = Math.max(margin, viewportW - margin - cardWidth)
  const left = Math.min(Math.max(clientX + gap, margin), maxLeft)
  let top = clientY + 16
  if (top + cardHeight > viewportH - margin) top = clientY - cardHeight - gap
  top = Math.max(margin, top)
  return { left, top }
}

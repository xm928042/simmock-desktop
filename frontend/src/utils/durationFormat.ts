function trimTrailingZeros(fixed: string): string {
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed
}

/**
 * Formats a millisecond duration for compact, precision-safe UI display.
 * Avoids raw IEEE-754 floating-point tails (e.g. `1.0209590000000002 ms`).
 */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms)) return '-'
  const clamped = ms < 0 ? 0 : ms
  if (clamped === 0) return '0 ms'
  if (clamped < 0.01) return '<0.01 ms'
  if (clamped < 10) return `${trimTrailingZeros(clamped.toFixed(2))} ms`
  if (clamped < 999.95) return `${trimTrailingZeros(clamped.toFixed(1))} ms`
  return `${trimTrailingZeros((clamped / 1000).toFixed(2))} s`
}

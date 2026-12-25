import type { RequestSettingsSpec } from '../types/host.ts'
import { DEFAULT_REQUEST_SETTINGS } from './httpDebugHelpers.ts'

export const REQUEST_SETTINGS_LIMITS = {
  timeoutMinMs: 100,
  timeoutMaxMs: 300000,
  maxResponseMinMb: 1,
  maxResponseMaxMb: 64,
  maxRedirectsMin: 0,
  maxRedirectsMax: 20,
  bytesPerMiB: 1024 * 1024,
} as const

export const TIMEOUT_QUICK_PRESETS_MS = [5000, 15000, 30000, 60000, 120000] as const
export const MAX_RESPONSE_QUICK_PRESETS_MB = [4, 16, 32, 64] as const
export const MAX_REDIRECTS_QUICK_PRESETS = [0, 3, 5, 10] as const

export interface NormalizedRequestSettings {
  timeout_ms: number
  follow_redirects: boolean
  max_redirects: number
  max_response_bytes: number
  insecure_tls: boolean
  auto_decompress: boolean
}

export function getMaxResponseMb(spec: RequestSettingsSpec): number {
  const defaultBytes =
    DEFAULT_REQUEST_SETTINGS.max_response_bytes ?? 16 * REQUEST_SETTINGS_LIMITS.bytesPerMiB
  const rawBytes = spec.max_response_bytes ?? defaultBytes
  const rounded = Math.round(rawBytes / REQUEST_SETTINGS_LIMITS.bytesPerMiB)
  return Math.min(
    REQUEST_SETTINGS_LIMITS.maxResponseMaxMb,
    Math.max(REQUEST_SETTINGS_LIMITS.maxResponseMinMb, rounded),
  )
}

export function normalizeRequestSettings(spec: RequestSettingsSpec): NormalizedRequestSettings {
  const defaultTimeout = DEFAULT_REQUEST_SETTINGS.timeout_ms ?? 30000
  const defaultRedirects = DEFAULT_REQUEST_SETTINGS.max_redirects ?? 5
  const rawTimeout = spec.timeout_ms ?? defaultTimeout
  const rawRedirects = spec.max_redirects ?? defaultRedirects
  const mb = getMaxResponseMb(spec)

  return {
    timeout_ms: Math.min(
      REQUEST_SETTINGS_LIMITS.timeoutMaxMs,
      Math.max(REQUEST_SETTINGS_LIMITS.timeoutMinMs, Math.round(rawTimeout)),
    ),
    follow_redirects: Boolean(spec.follow_redirects),
    max_redirects: Math.min(
      REQUEST_SETTINGS_LIMITS.maxRedirectsMax,
      Math.max(REQUEST_SETTINGS_LIMITS.maxRedirectsMin, Math.round(rawRedirects)),
    ),
    max_response_bytes: mb * REQUEST_SETTINGS_LIMITS.bytesPerMiB,
    insecure_tls: Boolean(spec.insecure_tls),
    auto_decompress: Boolean(spec.auto_decompress),
  }
}

export function clampTimeoutMs(raw: string | number): { value: number; clamped: boolean } {
  const fallback = DEFAULT_REQUEST_SETTINGS.timeout_ms ?? 30000
  const trimmed = typeof raw === 'string' ? raw.trim() : String(raw)
  if (trimmed === '') {
    return { value: fallback, clamped: true }
  }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num <= 0) {
    return { value: fallback, clamped: true }
  }
  const rounded = Math.round(num)
  const clampedValue = Math.min(
    REQUEST_SETTINGS_LIMITS.timeoutMaxMs,
    Math.max(REQUEST_SETTINGS_LIMITS.timeoutMinMs, rounded),
  )
  return {
    value: clampedValue,
    clamped: clampedValue !== rounded,
  }
}

export function clampMaxResponseMb(
  raw: string | number,
): { mb: number; bytes: number; clamped: boolean } {
  const fallbackMb = getMaxResponseMb(DEFAULT_REQUEST_SETTINGS)
  const trimmed = typeof raw === 'string' ? raw.trim() : String(raw)
  if (trimmed === '') {
    return {
      mb: fallbackMb,
      bytes: fallbackMb * REQUEST_SETTINGS_LIMITS.bytesPerMiB,
      clamped: true,
    }
  }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num <= 0) {
    return {
      mb: fallbackMb,
      bytes: fallbackMb * REQUEST_SETTINGS_LIMITS.bytesPerMiB,
      clamped: true,
    }
  }
  const rounded = Math.round(num)
  const clampedMb = Math.min(
    REQUEST_SETTINGS_LIMITS.maxResponseMaxMb,
    Math.max(REQUEST_SETTINGS_LIMITS.maxResponseMinMb, rounded),
  )
  return {
    mb: clampedMb,
    bytes: clampedMb * REQUEST_SETTINGS_LIMITS.bytesPerMiB,
    clamped: clampedMb !== rounded,
  }
}

export function clampMaxRedirects(raw: string | number): { value: number; clamped: boolean } {
  const fallback = DEFAULT_REQUEST_SETTINGS.max_redirects ?? 5
  const trimmed = typeof raw === 'string' ? raw.trim() : String(raw)
  if (trimmed === '') {
    return { value: fallback, clamped: true }
  }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0) {
    return { value: fallback, clamped: true }
  }
  const rounded = Math.round(num)
  const clampedValue = Math.min(
    REQUEST_SETTINGS_LIMITS.maxRedirectsMax,
    Math.max(REQUEST_SETTINGS_LIMITS.maxRedirectsMin, rounded),
  )
  return {
    value: clampedValue,
    clamped: clampedValue !== rounded,
  }
}

export function countCustomizedSettings(spec: RequestSettingsSpec): number {
  const current = normalizeRequestSettings(spec)
  const defaults = normalizeRequestSettings(DEFAULT_REQUEST_SETTINGS)
  let count = 0
  if (current.timeout_ms !== defaults.timeout_ms) count += 1
  if (current.max_response_bytes !== defaults.max_response_bytes) count += 1
  if (current.follow_redirects !== defaults.follow_redirects) count += 1
  if (current.follow_redirects && current.max_redirects !== defaults.max_redirects) count += 1
  if (current.auto_decompress !== defaults.auto_decompress) count += 1
  if (current.insecure_tls !== defaults.insecure_tls) count += 1
  return count
}

export function isDefaultRequestSettings(spec: RequestSettingsSpec): boolean {
  return countCustomizedSettings(spec) === 0
}

export function formatTimeoutDuration(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms))
  if (safeMs < 1000) {
    return `${safeMs} ms`
  }
  if (safeMs >= 60000 && safeMs % 60000 === 0) {
    return `${safeMs / 60000}m`
  }
  const seconds = safeMs / 1000
  return `${Number(seconds.toFixed(1))}s`
}

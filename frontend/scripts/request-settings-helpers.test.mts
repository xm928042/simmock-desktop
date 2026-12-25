import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_REQUEST_SETTINGS } from '../src/utils/httpDebugHelpers.ts'
import {
  clampMaxRedirects,
  clampMaxResponseMb,
  clampTimeoutMs,
  countCustomizedSettings,
  formatTimeoutDuration,
  getMaxResponseMb,
  isDefaultRequestSettings,
  REQUEST_SETTINGS_LIMITS,
} from '../src/utils/requestSettingsHelpers.ts'

test('clampTimeoutMs clamps bounds and falls back cleanly on invalid input', () => {
  assert.deepEqual(clampTimeoutMs('50'), { value: 100, clamped: true })
  assert.deepEqual(clampTimeoutMs('999999'), { value: 300000, clamped: true })
  assert.deepEqual(clampTimeoutMs('15000'), { value: 15000, clamped: false })
  assert.deepEqual(clampTimeoutMs('15000.4'), { value: 15000, clamped: false })
  assert.deepEqual(clampTimeoutMs(''), { value: 30000, clamped: true })
  assert.deepEqual(clampTimeoutMs('-500'), { value: 30000, clamped: true })
  assert.deepEqual(clampTimeoutMs('abc'), { value: 30000, clamped: true })
})

test('clampMaxResponseMb clamps 1..64 MiB and computes bytes', () => {
  const mib = REQUEST_SETTINGS_LIMITS.bytesPerMiB
  assert.deepEqual(clampMaxResponseMb('0'), { mb: 16, bytes: 16 * mib, clamped: true })
  assert.deepEqual(clampMaxResponseMb('128'), { mb: 64, bytes: 64 * mib, clamped: true })
  assert.deepEqual(clampMaxResponseMb('0.4'), { mb: 1, bytes: mib, clamped: true })
  assert.deepEqual(clampMaxResponseMb('32'), { mb: 32, bytes: 32 * mib, clamped: false })
  assert.deepEqual(clampMaxResponseMb(''), { mb: 16, bytes: 16 * mib, clamped: true })
  assert.equal(getMaxResponseMb({ ...DEFAULT_REQUEST_SETTINGS, max_response_bytes: null }), 16)
})

test('clampMaxRedirects clamps 0..20 and keeps 0 valid', () => {
  assert.deepEqual(clampMaxRedirects('0'), { value: 0, clamped: false })
  assert.deepEqual(clampMaxRedirects('25'), { value: 20, clamped: true })
  assert.deepEqual(clampMaxRedirects('-1'), { value: 5, clamped: true })
  assert.deepEqual(clampMaxRedirects('7'), { value: 7, clamped: false })
  assert.deepEqual(clampMaxRedirects(''), { value: 5, clamped: true })
})

test('default detection and customized count ignore max_redirects when follow_redirects is off', () => {
  assert.equal(isDefaultRequestSettings(DEFAULT_REQUEST_SETTINGS), true)
  assert.equal(countCustomizedSettings(DEFAULT_REQUEST_SETTINGS), 0)

  const noFollow = {
    ...DEFAULT_REQUEST_SETTINGS,
    follow_redirects: false,
    max_redirects: 0,
  }
  assert.equal(countCustomizedSettings(noFollow), 1)
  assert.equal(isDefaultRequestSettings(noFollow), false)

  const customized = {
    ...DEFAULT_REQUEST_SETTINGS,
    timeout_ms: 15000,
    insecure_tls: true,
    max_redirects: 10,
  }
  assert.equal(countCustomizedSettings(customized), 3)
})

test('formatTimeoutDuration formats ms, seconds, and whole minutes cleanly', () => {
  assert.equal(formatTimeoutDuration(250), '250 ms')
  assert.equal(formatTimeoutDuration(5000), '5s')
  assert.equal(formatTimeoutDuration(1500), '1.5s')
  assert.equal(formatTimeoutDuration(60000), '1m')
  assert.equal(formatTimeoutDuration(120000), '2m')
  assert.equal(formatTimeoutDuration(90000), '90s')
})

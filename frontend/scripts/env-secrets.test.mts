import assert from 'node:assert/strict'
import test from 'node:test'

import {
  clearMemorySecretsFallback,
  deleteSecret,
  listSecretKeys,
  setSecret,
} from '../src/services/desktopBridge.ts'
import {
  envSecretScope,
  maskSecretValue,
  persistEnvironmentWithSecrets,
} from '../src/utils/envSecrets.ts'

test('persistEnvironmentWithSecrets isolates secret values into OS keychain bridge and excludes them from Git JSON', async () => {
  clearMemorySecretsFallback()
  const bridge = { setSecret, deleteSecret, listSecretKeys }

  const { sanitizedEnv, keyringFallbackUsed } = await persistEnvironmentWithSecrets({
    workspaceCode: 'orders-demo',
    env: {
      id: 'staging',
      name: 'Staging',
      base_url: 'http://127.0.0.1:9001',
      variables: { API_VERSION: 'v1' },
      secret_keys: ['OLD_KEY'],
    },
    secretValues: {
      API_KEY: 'super-secret-value-999!@#',
      ZH_SECRET: '密钥值-abc',
    },
    removedSecretKeys: ['OLD_KEY'],
    bridge,
  })

  assert.equal(keyringFallbackUsed, true) // Node fallback returns false -> fallback active
  const serialized = JSON.stringify(sanitizedEnv)
  assert.ok(!serialized.includes('super-secret-value-999'))
  assert.ok(!serialized.includes('密钥值-abc'))
  assert.deepEqual(sanitizedEnv.variables, { API_VERSION: 'v1' })
  assert.deepEqual(sanitizedEnv.secret_keys, ['API_KEY', 'ZH_SECRET'])

  const storedKeys = await listSecretKeys(envSecretScope('orders-demo', 'staging'))
  assert.deepEqual(storedKeys.sort(), ['API_KEY', 'ZH_SECRET'])
  assert.equal(maskSecretValue('any-secret'), '••••••••')
  clearMemorySecretsFallback()
})

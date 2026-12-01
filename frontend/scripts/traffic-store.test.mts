import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'

import {
  MAX_TRAFFIC_EVENTS,
  buildCurlCommand,
  nextBackoffMs,
  useTrafficStore,
} from '../src/stores/traffic.ts'

test('trafficStore enforces 500-item ring buffer cap', () => {
  setActivePinia(createPinia())
  const store = useTrafficStore()
  assert.equal(MAX_TRAFFIC_EVENTS, 500)

  for (let i = 1; i <= 650; i++) {
    store.pushEvent({
      workspace_id: 1,
      method: 'GET',
      path: `/items/${i}`,
      status_code: 200,
      match_source: 'exact',
      latency_ms: 12,
    })
  }

  assert.equal(store.events.length, 500)
  assert.equal(store.events[0].path, '/items/650')
  assert.equal(store.events[499].path, '/items/151')
})

test('nextBackoffMs caps exponential reconnect backoff at 30000ms', () => {
  assert.equal(nextBackoffMs(0), 1000)
  assert.equal(nextBackoffMs(1), 2000)
  assert.equal(nextBackoffMs(2), 4000)
  assert.equal(nextBackoffMs(4), 16000)
  assert.equal(nextBackoffMs(5), 30000)
  assert.equal(nextBackoffMs(9), 30000)
})

test('trafficStore supports pause/resume, clear, and cURL formatting', () => {
  setActivePinia(createPinia())
  const store = useTrafficStore()
  store.setPaused(true)
  store.pushEvent({
    workspace_id: 1,
    method: 'POST',
    path: '/orders',
    status_code: 201,
    match_source: 'stub',
    latency_ms: 4,
  })
  assert.equal(store.events.length, 0)

  store.setPaused(false)
  store.pushEvent({
    workspace_id: 1,
    method: 'POST',
    path: '/orders',
    status_code: 201,
    match_source: 'stub',
    latency_ms: 4,
  })
  assert.equal(store.events.length, 1)

  const curl = buildCurlCommand(store.events[0], 9001)
  assert.ok(curl.includes('curl -X POST'))
  assert.ok(curl.includes('http://127.0.0.1:9001/orders'))

  store.clear()
  assert.equal(store.events.length, 0)
})

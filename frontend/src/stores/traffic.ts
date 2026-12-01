import { ref } from 'vue'
import { defineStore } from 'pinia'
import { sidecarClient, type TrafficLogEntry } from '../services/sidecarClient.ts'

export const MAX_TRAFFIC_EVENTS = 500

export function nextBackoffMs(attempt: number): number {
  const exp = Math.min(10, Math.max(0, attempt))
  return Math.min(30_000, 1000 * Math.pow(2, exp))
}

function shellEscapeSingleQuote(val: string): string {
  return val.replace(/'/g, "'\"'\"'")
}

export function buildCurlCommand(ev: TrafficLogEntry, port = 9001): string {
  const path = ev.path.startsWith('/') ? ev.path : `/${ev.path}`
  const url = `http://127.0.0.1:${port}${path}`
  const parts = [`curl -X ${ev.method.toUpperCase()} '${shellEscapeSingleQuote(url)}'`]
  if (ev.request_body && typeof ev.request_body === 'string' && ev.request_body.trim()) {
    parts.push(`-d '${shellEscapeSingleQuote(ev.request_body)}'`)
  }
  return parts.join(' ')
}

export const useTrafficStore = defineStore('traffic', () => {
  const events = ref<TrafficLogEntry[]>([])
  const paused = ref<boolean>(false)
  const connectionState = ref<'connected' | 'reconnecting' | 'disconnected'>('disconnected')
  const reconnectAttempts = ref<number>(0)

  let stream: EventSource | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let stopped = true
  let workspaceReloadHandler: ((workspaceId: number) => void) | null = null

  function setPaused(val: boolean): void {
    paused.value = val
  }

  function clear(): void {
    events.value = []
  }

  function pushEvent(entry: TrafficLogEntry): void {
    if (paused.value) return
    events.value.unshift(entry)
    if (events.value.length > MAX_TRAFFIC_EVENTS) {
      events.value.length = MAX_TRAFFIC_EVENTS
    }
  }

  function onWorkspaceReloaded(cb: (workspaceId: number) => void): void {
    workspaceReloadHandler = cb
  }

  function scheduleReconnect(): void {
    if (stopped) return
    if (reconnectTimer) clearTimeout(reconnectTimer)
    connectionState.value = 'reconnecting'
    const delay = nextBackoffMs(reconnectAttempts.value)
    reconnectAttempts.value += 1
    reconnectTimer = setTimeout(() => {
      void openStream()
    }, delay)
  }

  async function openStream(): Promise<void> {
    if (stopped) return
    if (stream) {
      stream.close()
      stream = null
    }
    try {
      const es = await sidecarClient.openTrafficStream()
      stream = es
      es.addEventListener('connected', () => {
        connectionState.value = 'connected'
        reconnectAttempts.value = 0
      })
      es.addEventListener('traffic', (msg) => {
        try {
          const payload = JSON.parse((msg as MessageEvent).data) as TrafficLogEntry
          pushEvent(payload)
        } catch {
          // ignore malformed SSE frame
        }
      })
      es.addEventListener('workspace_reloaded', (msg) => {
        try {
          const payload = JSON.parse((msg as MessageEvent).data) as { workspace_id?: number }
          if (typeof payload.workspace_id === 'number' && workspaceReloadHandler) {
            workspaceReloadHandler(payload.workspace_id)
          }
        } catch {
          // ignore malformed reload frame
        }
      })
      es.onerror = () => {
        es.close()
        if (stream === es) stream = null
        scheduleReconnect()
      }
    } catch {
      scheduleReconnect()
    }
  }

  function connect(): void {
    stopped = false
    reconnectAttempts.value = 0
    void openStream()
  }

  function disconnect(): void {
    stopped = true
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (stream) {
      stream.close()
      stream = null
    }
    connectionState.value = 'disconnected'
  }

  return {
    events,
    paused,
    connectionState,
    reconnectAttempts,
    setPaused,
    clear,
    pushEvent,
    onWorkspaceReloaded,
    connect,
    disconnect,
  }
})

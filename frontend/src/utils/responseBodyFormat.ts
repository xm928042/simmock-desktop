import { formatXmlSimple } from './httpDebugHelpers.ts'
import { prettyJsonLossless } from './jsonPretty.ts'

export const WORKER_FORMAT_THRESHOLD = 128 * 1024
export const MAX_PREVIEW_HTML_CHARS = 2 * 1024 * 1024
const WORKER_IDLE_TTL_MS = 30_000

export function firstNonWhitespaceChar(text: string): string {
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) {
      return text[i]
    }
  }
  return ''
}

export function looksLikeJsonText(text: string): boolean {
  const first = firstNonWhitespaceChar(text)
  return first === '{' || first === '['
}

export function utf8ByteLength(text: string): number {
  let bytes = 0
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

export function inferResponseLanguage(
  raw: string,
  contentType: string,
  hasParsedJson = false,
): string {
  const ct = (contentType || '').toLowerCase()
  if (ct.includes('json')) return 'json'
  if (ct.includes('xml') || ct.includes('svg')) return 'xml'
  if (ct.includes('html')) return 'html'
  if (ct.includes('javascript') || ct.includes('ecmascript')) return 'javascript'
  if (ct.includes('css')) return 'css'
  if (hasParsedJson || looksLikeJsonText(raw)) return 'json'
  if (firstNonWhitespaceChar(raw) === '<') return 'html'
  return 'plaintext'
}

export function formatResponseBodySync(
  raw: string,
  contentType: string,
  skipJsonValidate = false,
): string {
  const first = firstNonWhitespaceChar(raw)
  if (!first) return ''
  const ct = (contentType || '').toLowerCase()
  if (
    (ct.includes('xml') || ct.includes('html') || ct.includes('svg')) &&
    first !== '{' &&
    first !== '['
  ) {
    return formatXmlSimple(raw)
  }
  if (first === '{' || first === '[') {
    return prettyJsonLossless(raw, { skipValidate: skipJsonValidate })
  }
  if (first === '<') {
    return formatXmlSimple(raw)
  }
  return raw
}

interface PendingFormatRequest {
  resolve: (formatted: string) => void
  raw: string
  contentType: string
  skipJsonValidate: boolean
  signal?: AbortSignal
  onAbort?: () => void
}

interface FormatWorkerResponse {
  id: number
  formatted: string
}

let workerInstance: Worker | null = null
let workerDisabled = false
let workerReqSeq = 0
let workerIdleTimer: ReturnType<typeof setTimeout> | null = null
const pendingRequests = new Map<number, PendingFormatRequest>()

function clearWorkerIdleTimer(): void {
  if (workerIdleTimer) {
    clearTimeout(workerIdleTimer)
    workerIdleTimer = null
  }
}

function scheduleWorkerIdleTerminate(): void {
  clearWorkerIdleTimer()
  if (pendingRequests.size > 0 || !workerInstance) return
  workerIdleTimer = setTimeout(() => {
    workerIdleTimer = null
    if (pendingRequests.size === 0 && workerInstance) {
      workerInstance.terminate()
      workerInstance = null
    }
  }, WORKER_IDLE_TTL_MS)
}

function cleanupPendingEntry(id: number): PendingFormatRequest | undefined {
  const entry = pendingRequests.get(id)
  if (!entry) return undefined
  pendingRequests.delete(id)
  if (entry.signal && entry.onAbort) {
    entry.signal.removeEventListener('abort', entry.onAbort)
  }
  return entry
}

function failWorkerAndFallback(): void {
  workerDisabled = true
  clearWorkerIdleTimer()
  if (workerInstance) {
    workerInstance.terminate()
    workerInstance = null
  }
  const entries = Array.from(pendingRequests.keys())
  for (const id of entries) {
    const entry = cleanupPendingEntry(id)
    if (!entry) continue
    if (entry.signal?.aborted) {
      entry.resolve('')
    } else {
      entry.resolve(
        formatResponseBodySync(entry.raw, entry.contentType, entry.skipJsonValidate),
      )
    }
  }
}

function getOrCreateWorker(): Worker | null {
  if (workerDisabled || typeof Worker === 'undefined') return null
  if (workerInstance) return workerInstance
  try {
    const worker = new Worker(
      new URL('./responseFormatter.worker.ts', import.meta.url),
      { type: 'module' },
    )
    worker.onmessage = (event: MessageEvent<FormatWorkerResponse>) => {
      const data = event.data
      if (!data || typeof data.id !== 'number') return
      const entry = cleanupPendingEntry(data.id)
      if (entry && !entry.signal?.aborted) {
        entry.resolve(data.formatted)
      }
      scheduleWorkerIdleTerminate()
    }
    worker.onerror = () => {
      failWorkerAndFallback()
    }
    workerInstance = worker
    return worker
  } catch {
    workerDisabled = true
    return null
  }
}

export function formatResponseBodyAsync(
  raw: string,
  contentType: string,
  skipJsonValidate = false,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return Promise.resolve('')
  if (raw.length < WORKER_FORMAT_THRESHOLD) {
    return Promise.resolve(formatResponseBodySync(raw, contentType, skipJsonValidate))
  }
  const worker = getOrCreateWorker()
  if (!worker) {
    return Promise.resolve(formatResponseBodySync(raw, contentType, skipJsonValidate))
  }
  clearWorkerIdleTimer()
  const id = ++workerReqSeq
  return new Promise<string>((resolve) => {
    const onAbort = () => {
      cleanupPendingEntry(id)
      resolve('')
      scheduleWorkerIdleTerminate()
    }
    const entry: PendingFormatRequest = {
      resolve,
      raw,
      contentType,
      skipJsonValidate,
      signal,
      onAbort,
    }
    pendingRequests.set(id, entry)
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      worker.postMessage({ id, raw, contentType, skipJsonValidate })
    } catch {
      const fallbackEntry = cleanupPendingEntry(id)
      if (fallbackEntry && !signal?.aborted) {
        fallbackEntry.resolve(formatResponseBodySync(raw, contentType, skipJsonValidate))
      }
      scheduleWorkerIdleTerminate()
    }
  })
}

export function disposeResponseFormatWorker(): void {
  clearWorkerIdleTimer()
  const ids = Array.from(pendingRequests.keys())
  for (const id of ids) {
    const entry = cleanupPendingEntry(id)
    entry?.resolve('')
  }
  if (workerInstance) {
    workerInstance.terminate()
    workerInstance = null
  }
}

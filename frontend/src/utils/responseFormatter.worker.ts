import { formatResponseBodySync } from './responseBodyFormat.ts'

interface FormatWorkerRequest {
  id: number
  raw: string
  contentType: string
  skipJsonValidate: boolean
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<FormatWorkerRequest>) => void) | null
  postMessage: (message: { id: number; formatted: string }) => void
}

workerScope.onmessage = (event: MessageEvent<FormatWorkerRequest>) => {
  const { id, raw, contentType, skipJsonValidate } = event.data
  const formatted = formatResponseBodySync(raw, contentType, skipJsonValidate)
  workerScope.postMessage({ id, formatted })
}

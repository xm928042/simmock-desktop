const INDENT_CACHE: string[] = ['']
const MAX_INDENT_DEPTH = 64

function indentOf(depth: number): string {
  const clamped = depth < 0 ? 0 : depth > MAX_INDENT_DEPTH ? MAX_INDENT_DEPTH : depth
  let cached = INDENT_CACHE[clamped]
  if (cached === undefined) {
    cached = '  '.repeat(clamped)
    INDENT_CACHE[clamped] = cached
  }
  return cached
}

export interface PrettyJsonOptions {
  skipValidate?: boolean
}

export function prettyJsonLossless(src: string, options?: PrettyJsonOptions): string {
  const s = src ?? ''
  const len = s.length
  const first = skipSpaces(s, 0)
  if (first >= len) return s

  const startCh = s.charCodeAt(first)
  // Fast O(1) reject for non-JSON payloads (e.g. HTML/XML/plain text)
  if (startCh !== 123 && startCh !== 91) return s

  const out: string[] = []
  let depth = 0
  let i = first

  while (i < len) {
    const code = s.charCodeAt(i)

    if (code === 34) {
      // '"' — scan entire string token and push as a single slice
      const strStart = i
      i += 1
      while (i < len) {
        const c = s.charCodeAt(i)
        if (c === 92) {
          i += 2
          continue
        }
        if (c === 34) {
          i += 1
          break
        }
        i += 1
      }
      if (i > len) return s
      out.push(s.slice(strStart, i))
      continue
    }

    if (code === 32 || code === 9 || code === 10 || code === 13) {
      i += 1
      continue
    }

    if (code === 123 || code === 91) {
      // '{' or '['
      const closerCode = code === 123 ? 125 : 93
      const j = skipSpaces(s, i + 1)
      if (j < len && s.charCodeAt(j) === closerCode) {
        out.push(code === 123 ? '{}' : '[]')
        i = j + 1
        continue
      }
      depth += 1
      out.push(code === 123 ? '{\n' : '[\n', indentOf(depth))
      i += 1
      continue
    }

    if (code === 125 || code === 93) {
      // '}' or ']'
      if (depth === 0) return s
      depth -= 1
      trimTrailingSpaces(out)
      out.push('\n', indentOf(depth), code === 125 ? '}' : ']')
      i += 1
      continue
    }

    if (code === 44) {
      // ','
      out.push(',\n', indentOf(depth))
      i += 1
      continue
    }

    if (code === 58) {
      // ':'
      out.push(': ')
      i += 1
      continue
    }

    const stop = scanScalarEnd(s, i)
    if (stop === i) {
      out.push(s[i])
      i += 1
    } else {
      out.push(s.slice(i, stop))
      i = stop
    }
  }

  if (depth !== 0) return s

  const result = out.join('')
  if (options?.skipValidate) return result
  try {
    JSON.parse(result)
    return result
  } catch {
    return s
  }
}

function skipSpaces(s: string, i: number): number {
  const len = s.length
  while (i < len) {
    const c = s.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break
    i += 1
  }
  return i
}

function scanScalarEnd(s: string, i: number): number {
  const len = s.length
  let j = i
  while (j < len) {
    const c = s.charCodeAt(j)
    if (
      c === 44 ||
      c === 125 ||
      c === 93 ||
      c === 58 ||
      c === 32 ||
      c === 9 ||
      c === 10 ||
      c === 13 ||
      c === 34
    ) {
      break
    }
    j += 1
  }
  return j
}

function trimTrailingSpaces(out: string[]): void {
  while (out.length > 0) {
    const t = out[out.length - 1]
    if (t === '' || isAllSpaces(t)) out.pop()
    else break
  }
}

function isAllSpaces(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) !== 32) return false
  }
  return true
}

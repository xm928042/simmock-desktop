export function prettyJsonLossless(src: string): string {
  const s = src ?? ''
  if (!s.trim()) return s

  const out: string[] = []
  let depth = 0
  let inStr = false
  let escaped = false
  let i = 0

  const pad = () => '  '.repeat(Math.max(0, depth))

  while (i < s.length) {
    const ch = s[i]

    if (inStr) {
      out.push(ch)
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      i += 1
      continue
    }

    if (ch === '"') {
      out.push(ch)
      inStr = true
      escaped = false
      i += 1
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1
      continue
    }

    if (ch === '{' || ch === '[') {
      const closer = ch === '{' ? '}' : ']'
      const j = skipSpaces(s, i + 1)
      if (s[j] === closer) {
        out.push(ch, closer)
        i = j + 1
        continue
      }
      out.push(ch, '\n')
      depth += 1
      out.push(pad())
      i += 1
      continue
    }

    if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1)
      trimTrailingSpaces(out)
      out.push('\n', pad(), ch)
      i += 1
      continue
    }

    if (ch === ',') {
      out.push(ch, '\n', pad())
      i += 1
      continue
    }

    if (ch === ':') {
      out.push(ch, ' ')
      i += 1
      continue
    }

    const stop = scanScalarEnd(s, i)
    out.push(s.slice(i, stop))
    i = stop
  }

  const result = out.join('')
  try {
    JSON.parse(result)
    return result
  } catch {
    return s
  }
}

function skipSpaces(s: string, i: number): number {
  while (i < s.length) {
    const c = s[i]
    if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') break
    i += 1
  }
  return i
}

function scanScalarEnd(s: string, i: number): number {
  let j = i
  while (j < s.length) {
    const c = s[j]
    if (
      c === ',' ||
      c === '}' ||
      c === ']' ||
      c === ':' ||
      c === ' ' ||
      c === '\t' ||
      c === '\n' ||
      c === '\r'
    ) {
      break
    }
    j += 1
  }
  return j
}

function trimTrailingSpaces(out: string[]): void {
  while (out.length) {
    const t = out[out.length - 1]
    if (t === '' || /^ +$/.test(t)) out.pop()
    else break
  }
}

/**
 * Zero-dependency pure TypeScript QR Code encoder (ISO/IEC 18004, Byte mode, ECC Level M).
 * Supports QR Versions 1 through 6 (up to 106 UTF-8 bytes) and emits a single SVG path
 * with viewBox dimensions so UI components never inject raw HTML strings or rely on external QR libraries.
 */

interface QrVersionSpec {
  readonly version: number
  readonly size: number
  readonly totalDataCodewords: number
  readonly ecCodewordsPerBlock: number
  readonly blockCount: number
  readonly alignmentCenters: readonly number[]
}

const VERSION_SPECS: readonly QrVersionSpec[] = [
  { version: 1, size: 21, totalDataCodewords: 16, ecCodewordsPerBlock: 10, blockCount: 1, alignmentCenters: [] },
  { version: 2, size: 25, totalDataCodewords: 28, ecCodewordsPerBlock: 16, blockCount: 1, alignmentCenters: [6, 18] },
  { version: 3, size: 29, totalDataCodewords: 44, ecCodewordsPerBlock: 26, blockCount: 1, alignmentCenters: [6, 22] },
  { version: 4, size: 33, totalDataCodewords: 64, ecCodewordsPerBlock: 18, blockCount: 2, alignmentCenters: [6, 26] },
  { version: 5, size: 37, totalDataCodewords: 86, ecCodewordsPerBlock: 24, blockCount: 2, alignmentCenters: [6, 30] },
  { version: 6, size: 41, totalDataCodewords: 108, ecCodewordsPerBlock: 16, blockCount: 4, alignmentCenters: [6, 34] },
]

// Galois Field GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
;(function initGfTables() {
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
})()

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function buildRsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function computeRsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = buildRsGenerator(ecCount)
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0]
    for (let j = 0; j < ecCount - 1; j += 1) {
      rem[j] = rem[j + 1]
    }
    rem[ecCount - 1] = 0
    for (let j = 0; j < ecCount; j += 1) {
      rem[j] ^= gfMul(gen[j + 1], factor)
    }
  }
  return rem
}

function encodeBits(bytes: Uint8Array, spec: QrVersionSpec): number[] {
  const bits: number[] = []
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1)
    }
  }
  // Mode indicator: Byte = 0100
  pushBits(0b0100, 4)
  // Character count (8 bits for versions 1..9)
  pushBits(bytes.length, 8)
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8)
  }

  const maxBits = spec.totalDataCodewords * 8
  const terminator = Math.min(4, maxBits - bits.length)
  pushBits(0, terminator)
  while (bits.length % 8 !== 0) {
    bits.push(0)
  }

  const dataCw: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | bits[i + b]
    }
    dataCw.push(byte)
  }

  const padBytes = [0xec, 0x11]
  let padIdx = 0
  while (dataCw.length < spec.totalDataCodewords) {
    dataCw.push(padBytes[padIdx % 2])
    padIdx += 1
  }

  const blockSize = Math.floor(spec.totalDataCodewords / spec.blockCount)
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  for (let b = 0; b < spec.blockCount; b += 1) {
    const start = b * blockSize
    const block = Uint8Array.from(dataCw.slice(start, start + blockSize))
    dataBlocks.push(block)
    ecBlocks.push(computeRsRemainder(block, spec.ecCodewordsPerBlock))
  }

  const interleaved: number[] = []
  for (let i = 0; i < blockSize; i += 1) {
    for (let b = 0; b < spec.blockCount; b += 1) {
      interleaved.push(dataBlocks[b][i])
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (let b = 0; b < spec.blockCount; b += 1) {
      interleaved.push(ecBlocks[b][i])
    }
  }

  const finalBits: number[] = []
  for (const cw of interleaved) {
    for (let bit = 7; bit >= 0; bit -= 1) {
      finalBits.push((cw >>> bit) & 1)
    }
  }
  return finalBits
}

function makeEmptyMatrix(size: number): { modules: boolean[][]; reserved: boolean[][] } {
  const modules: boolean[][] = []
  const reserved: boolean[][] = []
  for (let r = 0; r < size; r += 1) {
    modules.push(Array<boolean>(size).fill(false))
    reserved.push(Array<boolean>(size).fill(false))
  }
  return { modules, reserved }
}

function placeFinder(
  modules: boolean[][],
  reserved: boolean[][],
  top: number,
  left: number,
  size: number,
): void {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr
      const c = left + dc
      if (r < 0 || r >= size || c < 0 || c >= size) continue
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
      const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
      const isInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
      modules[r][c] = inOuter && (isBorder || isInner)
      reserved[r][c] = true
    }
  }
}

function placeAlignment(
  modules: boolean[][],
  reserved: boolean[][],
  centerR: number,
  centerC: number,
): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const r = centerR + dr
      const c = centerC + dc
      const dist = Math.max(Math.abs(dr), Math.abs(dc))
      modules[r][c] = dist === 2 || dist === 0
      reserved[r][c] = true
    }
  }
}

function maskMatches(maskId: number, row: number, col: number): boolean {
  switch (maskId) {
    case 0:
      return (row + col) % 2 === 0
    case 1:
      return row % 2 === 0
    case 2:
      return col % 3 === 0
    case 3:
      return (row + col) % 3 === 0
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0
    default:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0
  }
}

function computeFormatBits(maskId: number): number {
  // Error correction level M = 00
  const data = (0b00 << 3) | (maskId & 0x07)
  let rem = data << 10
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10)
    }
  }
  return ((data << 10) | rem) ^ 0x5412
}

function writeFormatInfo(modules: boolean[][], size: number, maskId: number): void {
  const fmt = computeFormatBits(maskId)
  const bitAt = (idx: number): boolean => ((fmt >>> idx) & 1) === 1

  for (let i = 0; i <= 5; i += 1) modules[8][i] = bitAt(14 - i)
  modules[8][7] = bitAt(8)
  modules[8][8] = bitAt(7)
  modules[7][8] = bitAt(6)
  for (let i = 9; i <= 14; i += 1) modules[14 - i][8] = bitAt(14 - i)

  for (let i = 0; i <= 6; i += 1) modules[size - 1 - i][8] = bitAt(14 - i)
  modules[size - 8][8] = true // mandatory dark module
  for (let i = 0; i <= 7; i += 1) modules[8][size - 8 + i] = bitAt(7 - i)
}

function scorePenalty(modules: boolean[][], size: number): number {
  let score = 0
  // Horizontal & vertical runs
  for (let r = 0; r < size; r += 1) {
    let runH = 1
    let runV = 1
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === modules[r][c - 1]) runH += 1
      else {
        if (runH >= 5) score += 3 + (runH - 5)
        runH = 1
      }
      if (modules[c][r] === modules[c - 1][r]) runV += 1
      else {
        if (runV >= 5) score += 3 + (runV - 5)
        runV = 1
      }
    }
    if (runH >= 5) score += 3 + (runH - 5)
    if (runV >= 5) score += 3 + (runV - 5)
  }
  // 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const val = modules[r][c]
      if (
        val === modules[r][c + 1] &&
        val === modules[r + 1][c] &&
        val === modules[r + 1][c + 1]
      ) {
        score += 3
      }
    }
  }
  // Dark module balance
  let dark = 0
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) dark += 1
    }
  }
  const pct = (dark * 100) / (size * size)
  score += Math.floor(Math.abs(pct - 50) / 5) * 10
  return score
}

export interface QrMatrixSvg {
  version: number
  size: number
  quietZone: number
  viewBoxSize: number
  modules: boolean[][]
  svgPath: string
}

/**
 * Encodes UTF-8 text into a QR matrix and compact SVG `<path>` string (`d` attribute).
 * Defaults to a 2-module quiet zone for reliable phone camera scanning.
 */
export function encodeQrSvg(text: string, quietZone = 2): QrMatrixSvg {
  const bytes = new TextEncoder().encode(text)
  const spec = VERSION_SPECS.find((s) => bytes.length * 8 + 12 <= s.totalDataCodewords * 8)
  if (!spec) {
    throw new Error(`QR payload exceeds supported 106-byte limit (got ${bytes.length} bytes)`)
  }

  const size = spec.size
  const codeBits = encodeBits(bytes, spec)
  const { modules: baseModules, reserved } = makeEmptyMatrix(size)

  placeFinder(baseModules, reserved, 0, 0, size)
  placeFinder(baseModules, reserved, 0, size - 7, size)
  placeFinder(baseModules, reserved, size - 7, 0, size)

  // Reserve format info strips & dark module
  for (let i = 0; i <= 8; i += 1) {
    reserved[8][i] = true
    reserved[i][8] = true
  }
  for (let i = size - 8; i < size; i += 1) {
    reserved[8][i] = true
    reserved[i][8] = true
  }
  baseModules[size - 8][8] = true

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    baseModules[6][i] = i % 2 === 0
    reserved[6][i] = true
    baseModules[i][6] = i % 2 === 0
    reserved[i][6] = true
  }

  // Alignment patterns (skip corners overlapping finder patterns)
  for (const ar of spec.alignmentCenters) {
    for (const ac of spec.alignmentCenters) {
      if (reserved[ar][ac]) continue
      placeAlignment(baseModules, reserved, ar, ac)
    }
  }

  // Place data bits in upward/downward zigzag columns
  let bitIdx = 0
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right -= 1
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step
      for (const dc of [0, -1]) {
        const col = right + dc
        if (col < 0 || reserved[row][col]) continue
        if (bitIdx < codeBits.length) {
          baseModules[row][col] = codeBits[bitIdx] === 1
          bitIdx += 1
        }
      }
    }
    upward = !upward
  }

  // Evaluate masks 0..7 and pick lowest penalty score
  let bestMask = 0
  let bestScore = Number.POSITIVE_INFINITY
  let bestModules = baseModules
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseModules.map((row) => [...row])
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!reserved[r][c] && maskMatches(mask, r, c)) {
          candidate[r][c] = !candidate[r][c]
        }
      }
    }
    writeFormatInfo(candidate, size, mask)
    const penalty = scorePenalty(candidate, size)
    if (penalty < bestScore) {
      bestScore = penalty
      bestMask = mask
      bestModules = candidate
    }
  }
  void bestMask

  const parts: string[] = []
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (bestModules[r][c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`)
      }
    }
  }

  return {
    version: spec.version,
    size,
    quietZone,
    viewBoxSize: size + quietZone * 2,
    modules: bestModules,
    svgPath: parts.join(''),
  }
}

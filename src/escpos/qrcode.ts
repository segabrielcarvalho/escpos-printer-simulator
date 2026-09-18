/**
 * QR Code Model 2 encoder (ISO/IEC 18004), zero dependencies.
 *
 * Produces the module matrix only (no quiet zone). Supports versions 1..40,
 * error correction levels L/M/Q/H and a single numeric, alphanumeric or byte
 * segment, which is what ESC/POS `GS ( k` (fn 080) needs.
 */

export type QrEcLevel = 'L' | 'M' | 'Q' | 'H';

export interface QrMatrix {
  version: number;
  /** Modules per side: 17 + 4 * version. */
  size: number;
  /** Mask pattern 0..7 that was applied. */
  mask: number;
  /** Row-major rows, '1' = dark module, '0' = light module. No quiet zone. */
  rows: string[];
}

// ---------------------------------------------------------------------------
// Tables (index 0 unused so that the index is the version number)

/** Error correction codewords per block. */
const EC_PER_BLOCK: Record<QrEcLevel, readonly number[]> = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  Q: [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  H: [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
};

/** Number of error correction blocks. */
const BLOCK_COUNT: Record<QrEcLevel, readonly number[]> = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  Q: [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  H: [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
};

/** Format-information EC indicator bits. */
const EC_FORMAT_BITS: Record<QrEcLevel, number> = { L: 1, M: 0, Q: 3, H: 2 };

const ALPHANUMERIC_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

type SegmentMode = 'numeric' | 'alphanumeric' | 'byte';

const MODE_INDICATOR: Record<SegmentMode, number> = { numeric: 0x1, alphanumeric: 0x2, byte: 0x4 };

/** Character count indicator widths for version groups 1-9, 10-26, 27-40. */
const COUNT_BITS: Record<SegmentMode, readonly [number, number, number]> = {
  numeric: [10, 12, 14],
  alphanumeric: [9, 11, 13],
  byte: [8, 16, 16],
};

// ---------------------------------------------------------------------------
// Capacity helpers

/** Number of modules available for data + EC codewords (incl. remainder bits). */
function rawDataModules(version: number): number {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    modules -= (25 * align - 10) * align - 55;
    if (version >= 7) modules -= 36;
  }
  return modules;
}

function totalCodewords(version: number): number {
  return Math.floor(rawDataModules(version) / 8);
}

function dataCodewords(version: number, ec: QrEcLevel): number {
  return totalCodewords(version) - EC_PER_BLOCK[ec][version]! * BLOCK_COUNT[ec][version]!;
}

function countBits(mode: SegmentMode, version: number): number {
  const group = version <= 9 ? 0 : version <= 26 ? 1 : 2;
  return COUNT_BITS[mode][group];
}

// ---------------------------------------------------------------------------
// Bit buffer

class BitBuffer {
  bits: number[] = [];

  push(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }
}

// ---------------------------------------------------------------------------
// Segment encoding

function chooseMode(data: Uint8Array): SegmentMode {
  let numeric = true;
  let alnum = true;
  for (const b of data) {
    if (b < 0x30 || b > 0x39) numeric = false;
    if (ALPHANUMERIC_CHARSET.indexOf(String.fromCharCode(b)) < 0 || b >= 0x80) alnum = false;
    if (!numeric && !alnum) break;
  }
  if (numeric) return 'numeric';
  if (alnum) return 'alphanumeric';
  return 'byte';
}

function payloadBitLength(mode: SegmentMode, n: number): number {
  switch (mode) {
    case 'numeric':
      return Math.floor(n / 3) * 10 + (n % 3 === 0 ? 0 : n % 3 === 1 ? 4 : 7);
    case 'alphanumeric':
      return Math.floor(n / 2) * 11 + (n % 2) * 6;
    default:
      return n * 8;
  }
}

function appendPayload(buf: BitBuffer, mode: SegmentMode, data: Uint8Array): void {
  if (mode === 'numeric') {
    for (let i = 0; i < data.length; i += 3) {
      const chunk = data.subarray(i, i + 3);
      let value = 0;
      for (const b of chunk) value = value * 10 + (b - 0x30);
      buf.push(value, chunk.length * 3 + 1);
    }
  } else if (mode === 'alphanumeric') {
    const idx = (b: number): number => ALPHANUMERIC_CHARSET.indexOf(String.fromCharCode(b));
    let i = 0;
    for (; i + 1 < data.length; i += 2) buf.push(idx(data[i]!) * 45 + idx(data[i + 1]!), 11);
    if (i < data.length) buf.push(idx(data[i]!), 6);
  } else {
    for (const b of data) buf.push(b, 8);
  }
}

// ---------------------------------------------------------------------------
// Reed-Solomon over GF(256), primitive polynomial x^8 + x^4 + x^3 + x^2 + 1

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

const generatorCache = new Map<number, Uint8Array>();

/** Generator polynomial prod (x - a^i), i = 0..degree-1; coefficients high to low, leading 1 omitted. */
function rsGenerator(degree: number): Uint8Array {
  const cached = generatorCache.get(degree);
  if (cached) return cached;
  // poly[0] is the coefficient of the highest (non-monic) term.
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  const gen = Uint8Array.from(poly.slice(1));
  generatorCache.set(degree, gen);
  return gen;
}

function rsRemainder(data: Uint8Array, degree: number): Uint8Array {
  const gen = rsGenerator(degree);
  const rem = new Uint8Array(degree);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[degree - 1] = 0;
    for (let i = 0; i < degree; i++) rem[i] = rem[i]! ^ gfMul(gen[i]!, factor);
  }
  return rem;
}

function addEcAndInterleave(data: Uint8Array, version: number, ec: QrEcLevel): Uint8Array {
  const numBlocks = BLOCK_COUNT[ec][version]!;
  const ecLen = EC_PER_BLOCK[ec][version]!;
  const total = totalCodewords(version);
  const numShort = numBlocks - (total % numBlocks);
  const shortLen = Math.floor(total / numBlocks); // data + ec of a short block
  const blocksData: Uint8Array[] = [];
  const blocksEc: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const len = shortLen - ecLen + (b < numShort ? 0 : 1);
    const block = data.subarray(offset, offset + len);
    offset += len;
    blocksData.push(block);
    blocksEc.push(rsRemainder(block, ecLen));
  }
  const out = new Uint8Array(total);
  let k = 0;
  const maxData = shortLen - ecLen + 1;
  for (let i = 0; i < maxData; i++) {
    for (const block of blocksData) if (i < block.length) out[k++] = block[i]!;
  }
  for (let i = 0; i < ecLen; i++) {
    for (const block of blocksEc) out[k++] = block[i]!;
  }
  return out;
}

// ---------------------------------------------------------------------------
// BCH codes for format / version information

function bchRemainder(value: number, generator: number, genDegree: number): number {
  let v = value << genDegree;
  for (let bit = 31 - Math.clz32(v); bit >= genDegree; bit--) {
    if ((v >>> bit) & 1) v ^= generator << (bit - genDegree);
  }
  return v;
}

/** 15-bit format information (already XOR-masked with 0x5412). */
export function formatBits(ec: QrEcLevel, mask: number): number {
  const data = (EC_FORMAT_BITS[ec] << 3) | mask;
  return ((data << 10) | bchRemainder(data, 0x537, 10)) ^ 0x5412;
}

/** 18-bit version information (versions 7..40). */
export function versionBits(version: number): number {
  return (version << 12) | bchRemainder(version, 0x1f25, 12);
}

// ---------------------------------------------------------------------------
// Matrix construction

function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const size = 17 + 4 * version;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const positions = [6];
  for (let pos = size - 7, i = 0; i < count - 1; i++, pos -= step) positions.splice(1, 0, pos);
  return positions;
}

class Grid {
  size: number;
  dark: Uint8Array;
  reserved: Uint8Array;

  constructor(size: number) {
    this.size = size;
    this.dark = new Uint8Array(size * size);
    this.reserved = new Uint8Array(size * size);
  }

  /** x = column, y = row. */
  setFn(x: number, y: number, dark: boolean): void {
    const i = y * this.size + x;
    this.dark[i] = dark ? 1 : 0;
    this.reserved[i] = 1;
  }
}

function drawFunctionPatterns(g: Grid, version: number): void {
  const size = g.size;
  // Timing patterns.
  for (let i = 0; i < size; i++) {
    g.setFn(6, i, i % 2 === 0);
    g.setFn(i, 6, i % 2 === 0);
  }
  // Finder patterns with separators.
  const finder = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        g.setFn(x, y, d !== 2 && d !== 4);
      }
    }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);
  // Alignment patterns (skip the three that overlap finders).
  const pos = alignmentPositions(version);
  const n = pos.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          g.setFn(pos[i]! + dx, pos[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  // Reserve format areas (real bits are written after masking) and dark module.
  drawFormat(g, 'L', 0);
  // Version information.
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      g.setFn(a, b, bit); // top-right block
      g.setFn(b, a, bit); // bottom-left block
    }
  }
}

function drawFormat(g: Grid, ec: QrEcLevel, mask: number): void {
  const bits = formatBits(ec, mask);
  const bit = (i: number): boolean => ((bits >>> i) & 1) === 1;
  const size = g.size;
  // Copy around the top-left finder.
  for (let i = 0; i <= 5; i++) g.setFn(8, i, bit(i));
  g.setFn(8, 7, bit(6));
  g.setFn(8, 8, bit(7));
  g.setFn(7, 8, bit(8));
  for (let i = 9; i < 15; i++) g.setFn(14 - i, 8, bit(i));
  // Split copy: bottom-left column and top-right row.
  for (let i = 0; i < 8; i++) g.setFn(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) g.setFn(8, size - 15 + i, bit(i));
  g.setFn(8, size - 8, true); // dark module
}

function placeCodewords(g: Grid, codewords: Uint8Array): void {
  const size = g.size;
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip the vertical timing column
    for (let step = 0; step < size; step++) {
      const y = upward ? size - 1 - step : step;
      for (let c = 0; c < 2; c++) {
        const x = right - c;
        const i = y * size + x;
        if (g.reserved[i]) continue;
        if (bitIndex < totalBits) {
          g.dark[i] = (codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1;
          bitIndex++;
        }
        // Remainder bits stay 0 (light).
      }
    }
    upward = !upward;
  }
}

function maskHit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function applyMask(g: Grid, mask: number): void {
  const size = g.size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (!g.reserved[i] && maskHit(mask, x, y)) g.dark[i] = g.dark[i]! ^ 1;
    }
  }
}

// ---------------------------------------------------------------------------
// Penalty scoring

const FINDER_LIKE_A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
const FINDER_LIKE_B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];

function linePenalty(line: Uint8Array): number {
  let penalty = 0;
  // Rule 1: runs of 5+ same-colour modules.
  let run = 1;
  for (let i = 1; i <= line.length; i++) {
    if (i < line.length && line[i] === line[i - 1]) {
      run++;
    } else {
      if (run >= 5) penalty += 3 + (run - 5);
      run = 1;
    }
  }
  // Rule 3: finder-like patterns 1:1:3:1:1 with 4 light modules on one side.
  for (let i = 0; i + 11 <= line.length; i++) {
    let a = true;
    let b = true;
    for (let k = 0; k < 11; k++) {
      if (line[i + k] !== FINDER_LIKE_A[k]) a = false;
      if (line[i + k] !== FINDER_LIKE_B[k]) b = false;
      if (!a && !b) break;
    }
    if (a) penalty += 40;
    if (b) penalty += 40;
  }
  return penalty;
}

function penaltyScore(g: Grid): number {
  const size = g.size;
  const m = g.dark;
  let penalty = 0;
  const line = new Uint8Array(size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) line[x] = m[y * size + x]!;
    penalty += linePenalty(line);
  }
  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) line[y] = m[y * size + x]!;
    penalty += linePenalty(line);
  }
  // Rule 2: 2x2 blocks of the same colour.
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = m[y * size + x];
      if (c === m[y * size + x + 1] && c === m[(y + 1) * size + x] && c === m[(y + 1) * size + x + 1]) penalty += 3;
    }
  }
  // Rule 4: balance of dark modules.
  let dark = 0;
  for (const v of m) dark += v;
  const total = size * size;
  const deviation = Math.abs(dark * 100 - total * 50) / total; // |percent - 50|
  penalty += Math.floor(deviation / 5) * 10;
  return penalty;
}

// ---------------------------------------------------------------------------
// Public API

/**
 * Encodes `data` as a QR Code Model 2 symbol using the smallest version that
 * fits at the requested error correction level. Throws if the data does not
 * fit in version 40.
 */
export function encodeQr(data: Uint8Array, ecLevel: QrEcLevel): QrMatrix {
  if (!(ecLevel in EC_PER_BLOCK)) throw new Error(`Invalid QR error correction level: ${String(ecLevel)}`);
  const mode = chooseMode(data);
  const payloadBits = payloadBitLength(mode, data.length);

  let version = 0;
  for (let v = 1; v <= 40; v++) {
    const cb = countBits(mode, v);
    if (data.length >= 1 << cb) continue;
    if (4 + cb + payloadBits <= dataCodewords(v, ecLevel) * 8) {
      version = v;
      break;
    }
  }
  if (version === 0) {
    throw new Error(
      `QR data too long: ${data.length} bytes (${mode} mode) do not fit in version 40 at error correction level ${ecLevel}`,
    );
  }

  // Build the data bit stream.
  const capacityBits = dataCodewords(version, ecLevel) * 8;
  const buf = new BitBuffer();
  buf.push(MODE_INDICATOR[mode], 4);
  buf.push(data.length, countBits(mode, version));
  appendPayload(buf, mode, data);
  buf.push(0, Math.min(4, capacityBits - buf.bits.length)); // terminator
  buf.push(0, (8 - (buf.bits.length % 8)) % 8); // byte align
  for (let pad = 0xec; buf.bits.length < capacityBits; pad ^= 0xec ^ 0x11) buf.push(pad, 8);

  const dataBytes = new Uint8Array(capacityBits / 8);
  for (let i = 0; i < buf.bits.length; i++) dataBytes[i >>> 3] = dataBytes[i >>> 3]! | (buf.bits[i]! << (7 - (i & 7)));

  const codewords = addEcAndInterleave(dataBytes, version, ecLevel);

  const size = 17 + 4 * version;
  const base = new Grid(size);
  drawFunctionPatterns(base, version);
  placeCodewords(base, codewords);

  let best: Grid | null = null;
  let bestMask = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const g = new Grid(size);
    g.dark.set(base.dark);
    g.reserved.set(base.reserved);
    applyMask(g, mask);
    drawFormat(g, ecLevel, mask);
    const score = penaltyScore(g);
    if (score < bestScore) {
      bestScore = score;
      best = g;
      bestMask = mask;
    }
  }

  const g = best!;
  const rows: string[] = [];
  for (let y = 0; y < size; y++) {
    let row = '';
    for (let x = 0; x < size; x++) row += g.dark[y * size + x] ? '1' : '0';
    rows.push(row);
  }
  return { version, size, mask: bestMask, rows };
}

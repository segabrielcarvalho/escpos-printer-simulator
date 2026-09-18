import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeQr, formatBits, versionBits } from '../src/escpos/qrcode.ts';
import type { QrEcLevel, QrMatrix } from '../src/escpos/qrcode.ts';

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const repeat = (ch: string, n: number): Uint8Array => bytes(ch.repeat(n));

function finderAt(m: QrMatrix, x0: number, y0: number): boolean {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const d = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      const expected = d === 2 ? '0' : '1';
      if (m.rows[y0 + dy]![x0 + dx] !== expected) return false;
    }
  }
  return true;
}

/** Reads the 15 format bits (MSB first) from the copy around the top-left finder. */
function readFormat(m: QrMatrix): string {
  let s = '';
  for (const x of [0, 1, 2, 3, 4, 5, 7, 8]) s += m.rows[8]![x];
  for (const y of [7, 5, 4, 3, 2, 1, 0]) s += m.rows[y]![8];
  return s;
}

/** Reads the second format copy (bottom-left column + top-right row), MSB first. */
function readFormatCopy(m: QrMatrix): string {
  const n = m.size;
  let s = '';
  for (let i = 14; i >= 8; i--) s += m.rows[n - 15 + i]![8];
  for (let i = 7; i >= 0; i--) s += m.rows[8]![n - 1 - i];
  return s;
}

test('byte mode: version 1 capacities per EC level', () => {
  const cap: Record<QrEcLevel, number> = { L: 17, M: 14, Q: 11, H: 7 };
  for (const level of ['L', 'M', 'Q', 'H'] as const) {
    assert.equal(encodeQr(repeat('a', cap[level]), level).version, 1, `${level} fits v1`);
    assert.equal(encodeQr(repeat('a', cap[level] + 1), level).version, 2, `${level} overflows to v2`);
  }
});

test('numeric and alphanumeric modes pack more characters', () => {
  assert.equal(encodeQr(repeat('7', 41), 'L').version, 1);
  assert.equal(encodeQr(repeat('7', 42), 'L').version, 2);
  assert.equal(encodeQr(repeat('A', 25), 'L').version, 1);
  assert.equal(encodeQr(repeat('A', 26), 'L').version, 2);
  // Lowercase is not in the alphanumeric set -> byte mode (17 max in v1-L).
  assert.equal(encodeQr(repeat('a', 25), 'L').version, 2);
});

test('higher EC levels need larger versions for the same data', () => {
  const data = bytes('https://example.com/pedido/123456?mesa=12');
  const versions = (['L', 'M', 'Q', 'H'] as const).map((l) => encodeQr(data, l).version);
  for (let i = 1; i < versions.length; i++) assert.ok(versions[i]! >= versions[i - 1]!);
  assert.ok(versions[3]! > versions[0]!);
});

test('size is 17 + 4 * version and rows are well formed', () => {
  for (const n of [1, 30, 100, 300, 1000, 2000]) {
    const m = encodeQr(repeat('x', n), 'M');
    assert.equal(m.size, 17 + 4 * m.version);
    assert.equal(m.rows.length, m.size);
    for (const row of m.rows) assert.match(row, new RegExp(`^[01]{${m.size}}$`));
    assert.ok(m.mask >= 0 && m.mask <= 7);
  }
});

test('finder patterns, timing patterns and dark module are present', () => {
  for (const level of ['L', 'H'] as const) {
    const m = encodeQr(bytes('Pedido nº 123 — ação'), level);
    const n = m.size;
    assert.ok(finderAt(m, 0, 0), 'top-left finder');
    assert.ok(finderAt(m, n - 7, 0), 'top-right finder');
    assert.ok(finderAt(m, 0, n - 7), 'bottom-left finder');
    // Separators are light.
    for (let i = 0; i < 8; i++) {
      assert.equal(m.rows[7]![i], '0');
      assert.equal(m.rows[i]![7], '0');
    }
    for (let i = 8; i < n - 8; i++) {
      assert.equal(m.rows[6]![i], i % 2 === 0 ? '1' : '0');
      assert.equal(m.rows[i]![6], i % 2 === 0 ? '1' : '0');
    }
    assert.equal(m.rows[n - 8]![8], '1', 'dark module');
  }
});

test('format information bits for known cases', () => {
  // Reference values from the QR specification (Annex C).
  assert.equal(formatBits('M', 0).toString(2).padStart(15, '0'), '101010000010010');
  assert.equal(formatBits('L', 0).toString(2).padStart(15, '0'), '111011111000100');
  assert.equal(formatBits('L', 4).toString(2).padStart(15, '0'), '110011000101111');
  assert.equal(formatBits('Q', 0).toString(2).padStart(15, '0'), '011010101011111');
  assert.equal(formatBits('H', 7).toString(2).padStart(15, '0'), '000100000111011');
});

test('format information is placed in both copies of the symbol', () => {
  for (const level of ['L', 'M', 'Q', 'H'] as const) {
    const m = encodeQr(bytes('HELLO WORLD'), level);
    const expected = formatBits(level, m.mask).toString(2).padStart(15, '0');
    assert.equal(readFormat(m), expected, `${level} copy 1`);
    assert.equal(readFormatCopy(m), expected, `${level} copy 2`);
  }
});

test('version information for version 7 and above', () => {
  assert.equal(versionBits(7).toString(2).padStart(18, '0'), '000111110010010100');
  assert.equal(versionBits(40).toString(2).padStart(18, '0'), '101000110001101001');
  const m = encodeQr(repeat('z', 200), 'M');
  assert.ok(m.version >= 7);
  const bits = versionBits(m.version);
  for (let i = 0; i < 18; i++) {
    const bit = String((bits >>> i) & 1);
    const a = m.size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    assert.equal(m.rows[b]![a], bit, `top-right bit ${i}`);
    assert.equal(m.rows[a]![b], bit, `bottom-left bit ${i}`);
  }
});

test('version 40 capacities and too-long data', () => {
  assert.equal(encodeQr(repeat('a', 2953), 'L').version, 40);
  assert.equal(encodeQr(repeat('a', 1273), 'H').version, 40);
  assert.equal(encodeQr(repeat('1', 7089), 'L').version, 40);
  assert.equal(encodeQr(repeat('A', 4296), 'L').version, 40);
  assert.throws(() => encodeQr(repeat('a', 2954), 'L'), /QR data too long/);
  assert.throws(() => encodeQr(repeat('a', 1274), 'H'), /QR data too long/);
  assert.throws(() => encodeQr(repeat('1', 7090), 'L'), /QR data too long/);
});

test('encoding is deterministic', () => {
  const a = encodeQr(bytes('determinism'), 'Q');
  const b = encodeQr(bytes('determinism'), 'Q');
  assert.deepEqual(a, b);
});

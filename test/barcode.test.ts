import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeBarcode } from '../src/escpos/barcode.ts';
import type { BarcodeSymbology } from '../src/escpos/barcode.ts';

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const enc = (sym: BarcodeSymbology, s: string) => encodeBarcode(sym, bytes(s));

test('EAN13 computes the check digit and has 95 modules', () => {
  const r = enc('EAN13', '400638133393');
  assert.equal(r.hri, '4006381333931');
  assert.equal(r.modules.length, 95);
  assert.match(r.modules, /^101[01]{42}01010[01]{42}101$/);
  assert.equal(enc('EAN13', '4006381333931').modules, r.modules);
  // Leading digit 4 -> parity LGLLGG; first data digit 0 in L = 0001101.
  assert.equal(r.modules.slice(3, 10), '0001101');
});

test('EAN13 with 13 digits uses the check digit as given', () => {
  assert.equal(enc('EAN13', '5901234123457').hri, '5901234123457');
  assert.equal(enc('EAN13', '5901234123450').hri, '5901234123450');
});

test('EAN8 check digit and exact modules', () => {
  const r = enc('EAN8', '9638507');
  assert.equal(r.hri, '96385074');
  assert.equal(r.modules.length, 67);
  assert.equal(
    r.modules,
    '101' + '0001011' + '0101111' + '0111101' + '0110111' + '01010' + '1001110' + '1110010' + '1000100' + '1011100' + '101',
  );
});

test('UPC-A check digit and 95 modules', () => {
  const r = enc('UPC-A', '03600029145');
  assert.equal(r.hri, '036000291452');
  assert.equal(r.modules.length, 95);
  assert.equal(enc('UPC-A', '036000291452').modules, r.modules);
  // UPC-A is EAN-13 with a leading zero.
  assert.equal(enc('EAN13', '0036000291452').modules, r.modules);
});

test('UPC-E exact modules for 0 425261 4 (all input forms)', () => {
  const expected = '101' + '0011101' + '0010011' + '0111001' + '0011011' + '0101111' + '0011001' + '010101';
  for (const input of ['425261', '0425261', '04252614', '04210000526', '042100005264']) {
    const r = enc('UPC-E', input);
    assert.equal(r.modules, expected, input);
    assert.equal(r.modules.length, 51);
    assert.equal(r.hri, '04252614', input);
    assert.equal(r.warning, undefined);
  }
});

test('UPC-E zero suppression variants and number system 1', () => {
  assert.equal(enc('UPC-E', '01200000345').hri, '01234505');
  assert.equal(enc('UPC-E', '01234500005').hri, '01234558');
  assert.equal(enc('UPC-E', '01230000045').hri, '01234531');
  assert.equal(enc('UPC-E', '01234000005').hri, '01234543');
  const ns1 = enc('UPC-E', '1234567');
  assert.equal(ns1.hri, '12345670');
  // NS 1, check 0 -> parity OOOEEE (inverse of EEEOOO); first digit 2 odd = 0010011.
  assert.equal(ns1.modules.slice(3, 10), '0010011');
  assert.equal(enc('UPC-E', '01234565').warning, undefined);
  assert.match(enc('UPC-E', '01234560').warning ?? '', /check digit/);
});

test('CODE39 adds start/stop and matches the exact pattern', () => {
  const star = '100010111011101';
  const a = '111010100010111';
  const r = enc('CODE39', 'A');
  assert.equal(r.hri, '*A*');
  assert.equal(r.modules, star + '0' + a + '0' + star);
  assert.deepEqual(enc('CODE39', '*A*'), r);
  // 15 modules per character + 1 gap.
  assert.equal(enc('CODE39', 'ABC-123').modules.length, 9 * 16 - 1);
});

test('ITF exact pattern', () => {
  const r = enc('ITF', '12');
  assert.equal(r.modules, '1010' + '111010001010111000' + '11101');
  assert.equal(r.hri, '12');
  assert.equal(enc('ITF', '123456').modules.length, 4 + 3 * 18 + 5);
});

test('CODABAR exact pattern, case-insensitive start/stop', () => {
  const r = enc('CODABAR', 'A1B');
  assert.equal(r.modules, '1011100010001' + '0' + '10101110001' + '0' + '1000100010111');
  assert.equal(r.hri, 'A1B');
  assert.equal(enc('CODABAR', 'a1b').modules, r.modules);
});

test('CODE93 exact pattern with C and K check characters', () => {
  // "A" = 10; C = 10*1 mod 47 = 10 ("A"); K = (10*2 + 10*1) mod 47 = 30 ("U").
  const r = enc('CODE93', 'A');
  assert.equal(r.modules, '101011110' + '110101000' + '110101000' + '110010110' + '101011110' + '1');
  assert.equal(r.hri, 'A');
  // "TEST93": C = '+' (41), K = '6'.
  const t = enc('CODE93', 'TEST93');
  assert.equal(t.modules.slice(9 * 7, 9 * 9), '101110110' + '100100010');
  assert.equal(t.modules.length, 9 * (6 + 4) + 1);
});

test('CODE128 set B exact pattern and checksum', () => {
  // Start B (104) + 'A' (33); check = (104 + 33) mod 103 = 34.
  const r = enc('CODE128', '{BA');
  assert.equal(r.modules, '11010010000' + '10100011000' + '10001011000' + '1100011101011');
  assert.equal(r.hri, 'A');
  assert.equal(r.warning, undefined);
});

test('CODE128 module count is 11 * (symbols) + 13', () => {
  const r = enc('CODE128', '{BHello');
  // start + 5 data + check = 7 symbols of 11 modules, stop = 13.
  assert.equal(r.modules.length, 11 * 7 + 13);
  // start A, FNC1, 'A', 'B', CODE C, check = 6 symbols.
  assert.equal(enc('CODE128', '{A{1AB{C').modules.length, 11 * 6 + 13);
});

test('CODE128 set C takes byte values 0..99 directly', () => {
  const r = encodeBarcode('CODE128', Uint8Array.from([0x7b, 0x43, 12, 34, 0, 99]));
  assert.equal(r.hri, '12340099');
  assert.equal(r.modules.length, 11 * 6 + 13);
  // Start C (105) + 12*1 + 34*2 + 0*3 + 99*4 = 581 -> 581 mod 103 = 66.
  assert.equal(r.modules.slice(0, 11), '11010011100'); // start C = 211232
  assert.equal(r.modules.slice(-24), '10010000110' + '1100011101011'); // value 66 = 121421, stop
  // ASCII digits in set C are values 49 and 50, not "12".
  assert.equal(encodeBarcode('CODE128', bytes('{C12')).hri, '4950');
  assert.throws(() => encodeBarcode('CODE128', Uint8Array.from([0x7b, 0x43, 100])), /code set C/);
});

test('CODE128 switching, shift, FNC and literal brace', () => {
  const r = enc('CODE128', '{Babc{C' + String.fromCharCode(12) + '{AXY');
  assert.equal(r.hri, 'abc12XY');
  assert.equal(enc('CODE128', '{B{{x').hri, '{x');
  assert.equal(enc('CODE128', '{A{SaB').hri, 'aB');
  assert.throws(() => enc('CODE128', '{A{Sab'), /code set A/);
  assert.equal(enc('CODE128', '{B{1A{2{3{4').hri, 'A');
  assert.throws(() => enc('CODE128', '{1{BA'), /selector/);
});

test('CODE128 without selector assumes {B and warns', () => {
  const r = enc('CODE128', 'Hi');
  assert.equal(r.warning, 'CODE128 data without code set selector; assumed {B');
  assert.equal(r.modules, enc('CODE128', '{BHi').modules);
  assert.equal(r.hri, 'Hi');
});

test('invalid input errors for every symbology', () => {
  const cases: [BarcodeSymbology, string | Uint8Array][] = [
    ['UPC-A', '1234567890'],
    ['UPC-A', '1234567890A'],
    ['UPC-E', '12345'],
    ['UPC-E', '2123456'],
    ['UPC-E', '01234567890'], // not zero-suppressible
    ['EAN13', '12345678901'],
    ['EAN13', '12345678901X'],
    ['EAN8', '123456'],
    ['EAN8', '1234567a'],
    ['CODE39', 'abc'],
    ['CODE39', ''],
    ['CODE39', 'A*B'],
    ['ITF', '123'],
    ['ITF', '12a4'],
    ['ITF', ''],
    ['CODABAR', '1234'],
    ['CODABAR', 'A12'],
    ['CODABAR', 'A1E2B'],
    ['CODE93', 'abc'],
    ['CODE93', ''],
    ['CODE128', '{X12'],
    ['CODE128', '{B'],
    ['CODE128', '{B{'],
    ['CODE128', '{Bab{Z'],
    ['CODE128', '{C{S'],
    ['CODE128', new Uint8Array([0x7b, 0x42, 0x10])],
    ['CODE128', new Uint8Array([0x7b, 0x41, 0x61])],
  ];
  for (const [sym, data] of cases) {
    const input = typeof data === 'string' ? bytes(data) : data;
    assert.throws(() => encodeBarcode(sym, input), Error, `${sym} ${String(data)}`);
  }
});

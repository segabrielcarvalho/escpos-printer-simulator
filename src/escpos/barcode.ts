/**
 * 1D barcode encoders for the symbologies supported by ESC/POS `GS k`.
 *
 * Output is a module string: '1' = bar, '0' = space, one character per narrow
 * module, without quiet zones. Two-width symbologies use a 3:1 wide/narrow
 * ratio. Data rules follow the Epson ESC/POS `GS k` documentation.
 */

export type BarcodeSymbology =
  | 'UPC-A'
  | 'UPC-E'
  | 'EAN13'
  | 'EAN8'
  | 'CODE39'
  | 'ITF'
  | 'CODABAR'
  | 'CODE93'
  | 'CODE128';

export interface BarcodeResult {
  /** '1' = bar module, '0' = space module; no quiet zones. */
  modules: string;
  /** Human readable interpretation printed with the symbol. */
  hri: string;
  /** Non-fatal remark about how the data was interpreted. */
  warning?: string;
}

// ---------------------------------------------------------------------------
// Helpers

function toAscii(data: Uint8Array): string {
  let s = '';
  for (const b of data) s += String.fromCharCode(b);
  return s;
}

function describe(data: Uint8Array): string {
  const s = toAscii(data);
  return JSON.stringify(s.length > 40 ? s.slice(0, 40) + '...' : s);
}

function requireDigits(name: string, s: string): void {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x30 || c > 0x39) {
      throw new Error(`${name}: invalid character ${JSON.stringify(s[i])} at position ${i}; only digits 0-9 are allowed`);
    }
  }
}

/** Expands a width sequence (alternating bar/space, starting with a bar) into modules. */
function widthsToModules(widths: string, startWithBar = true): string {
  let out = '';
  let bar = startWithBar;
  for (const w of widths) {
    out += (bar ? '1' : '0').repeat(Number(w));
    bar = !bar;
  }
  return out;
}

/** Expands a narrow/wide element pattern ('0' = narrow, '1' = wide) with wide = 3 modules. */
function nwToModules(pattern: string, startWithBar = true): string {
  let widths = '';
  for (const e of pattern) widths += e === '1' ? '3' : '1';
  return widthsToModules(widths, startWithBar);
}

// ---------------------------------------------------------------------------
// EAN / UPC

/** Left-hand odd parity (set A / "L") patterns; R = complement, G = reversed R. */
const EAN_L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const EAN_R = EAN_L.map((p) => p.replace(/[01]/g, (c) => (c === '0' ? '1' : '0')));
const EAN_G = EAN_R.map((p) => p.split('').reverse().join(''));

/** EAN-13 parity of left digits 2..7 given the leading digit (L = odd, G = even). */
const EAN13_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

/** UPC-E parity for number system 0, indexed by check digit (E = even/G, O = odd/L). NS 1 is the inverse. */
const UPCE_PARITY_NS0 = ['EEEOOO', 'EEOEOO', 'EEOOEO', 'EEOOOE', 'EOEEOO', 'EOOEEO', 'EOOOEE', 'EOEOEO', 'EOEOOE', 'EOOEOE'];

/** GS1 mod-10 check digit for a digit string (weights 3,1,3,... from the right). */
function gs1CheckDigit(digits: string): number {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = digits.charCodeAt(digits.length - 1 - i) - 0x30;
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10;
}

function ean13Modules(digits13: string): string {
  const parity = EAN13_PARITY[Number(digits13[0])]!;
  let out = '101';
  for (let i = 1; i <= 6; i++) {
    const d = Number(digits13[i]);
    out += parity[i - 1] === 'L' ? EAN_L[d] : EAN_G[d];
  }
  out += '01010';
  for (let i = 7; i <= 12; i++) out += EAN_R[Number(digits13[i])];
  return out + '101';
}

function encodeEanLike(name: string, s: string, shortLen: number): string {
  requireDigits(name, s);
  if (s.length !== shortLen && s.length !== shortLen + 1) {
    throw new Error(`${name}: expected ${shortLen} or ${shortLen + 1} digits, got ${s.length}`);
  }
  return s.length === shortLen ? s + String(gs1CheckDigit(s)) : s;
}

function encodeUpcA(s: string): BarcodeResult {
  const full = encodeEanLike('UPC-A', s, 11);
  return { modules: ean13Modules('0' + full), hri: full };
}

function encodeEan13(s: string): BarcodeResult {
  const full = encodeEanLike('EAN13', s, 12);
  return { modules: ean13Modules(full), hri: full };
}

function encodeEan8(s: string): BarcodeResult {
  const full = encodeEanLike('EAN8', s, 7);
  let modules = '101';
  for (let i = 0; i < 4; i++) modules += EAN_L[Number(full[i])];
  modules += '01010';
  for (let i = 4; i < 8; i++) modules += EAN_R[Number(full[i])];
  modules += '101';
  return { modules, hri: full };
}

/** Expands the 6 UPC-E data digits (with number system) into the 11-digit UPC-A body. */
function upcEExpand(ns: string, d: string): string {
  const last = d[5]!;
  switch (last) {
    case '0':
    case '1':
    case '2':
      return ns + d[0] + d[1] + last + '0000' + d[2] + d[3] + d[4];
    case '3':
      return ns + d[0] + d[1] + d[2] + '00000' + d[3] + d[4];
    case '4':
      return ns + d[0] + d[1] + d[2] + d[3] + '00000' + d[4];
    default:
      return ns + d[0] + d[1] + d[2] + d[3] + d[4] + '0000' + last;
  }
}

/** Zero-suppresses an 11-digit UPC-A body into 6 UPC-E digits, or returns null. */
function upcECompress(body11: string): string | null {
  const m = body11.slice(1, 6); // manufacturer
  const p = body11.slice(6, 11); // product
  const candidates: string[] = [];
  if (m.endsWith('00') && '012'.includes(m[2]!) && p.startsWith('00')) candidates.push(m[0]! + m[1]! + p[2]! + p[3]! + p[4]! + m[2]!);
  if (m.endsWith('00') && p.startsWith('000')) candidates.push(m[0]! + m[1]! + m[2]! + p[3]! + p[4]! + '3');
  if (m.endsWith('0') && p.startsWith('0000')) candidates.push(m[0]! + m[1]! + m[2]! + m[3]! + p[4]! + '4');
  if (p.startsWith('0000') && p[4]! >= '5') candidates.push(m + p[4]!);
  for (const c of candidates) if (upcEExpand(body11[0]!, c) === body11) return c;
  return null;
}

function encodeUpcE(s: string): BarcodeResult {
  requireDigits('UPC-E', s);
  let ns: string;
  let six: string;
  let givenCheck: string | undefined;
  switch (s.length) {
    case 6:
      ns = '0';
      six = s;
      break;
    case 7:
    case 8:
      ns = s[0]!;
      six = s.slice(1, 7);
      givenCheck = s[7];
      break;
    case 11:
    case 12: {
      ns = s[0]!;
      givenCheck = s[11];
      const compressed = upcECompress(s.slice(0, 11));
      if (compressed === null) {
        throw new Error(`UPC-E: UPC-A number ${s.slice(0, 11)} cannot be zero-suppressed to UPC-E`);
      }
      six = compressed;
      break;
    }
    default:
      throw new Error(`UPC-E: expected 6, 7, 8, 11 or 12 digits, got ${s.length}`);
  }
  if (ns !== '0' && ns !== '1') throw new Error(`UPC-E: number system must be 0 or 1, got ${ns}`);
  const check = gs1CheckDigit(upcEExpand(ns, six));
  let warning: string | undefined;
  if (givenCheck !== undefined && Number(givenCheck) !== check) {
    warning = `UPC-E check digit ${givenCheck} is wrong; using computed ${check}`;
  }
  let parity = UPCE_PARITY_NS0[check]!;
  if (ns === '1') parity = parity.replace(/[EO]/g, (c) => (c === 'E' ? 'O' : 'E'));
  let modules = '101';
  for (let i = 0; i < 6; i++) {
    const d = Number(six[i]);
    modules += parity[i] === 'O' ? EAN_L[d] : EAN_G[d];
  }
  modules += '010101';
  const result: BarcodeResult = { modules, hri: ns + six + String(check) };
  if (warning) result.warning = warning;
  return result;
}

// ---------------------------------------------------------------------------
// CODE39 (9 elements: b s b s b s b s b; '1' = wide)

const CODE39: Record<string, string> = {
  '0': '000110100', '1': '100100001', '2': '001100001', '3': '101100000', '4': '000110001',
  '5': '100110000', '6': '001110000', '7': '000100101', '8': '100100100', '9': '001100100',
  A: '100001001', B: '001001001', C: '101001000', D: '000011001', E: '100011000',
  F: '001011000', G: '000001101', H: '100001100', I: '001001100', J: '000011100',
  K: '100000011', L: '001000011', M: '101000010', N: '000010011', O: '100010010',
  P: '001010010', Q: '000000111', R: '100000110', S: '001000110', T: '000010110',
  U: '110000001', V: '011000001', W: '111000000', X: '010010001', Y: '110010000',
  Z: '011010000', '-': '010000101', '.': '110000100', ' ': '011000100', '*': '010010100',
  $: '010101000', '/': '010100010', '+': '010001010', '%': '000101010',
};

function encodeCode39(s: string): BarcodeResult {
  if (s.length === 0) throw new Error('CODE39: data must not be empty');
  for (let i = 0; i < s.length; i++) {
    if (!(s[i]! in CODE39)) {
      throw new Error(`CODE39: invalid character ${JSON.stringify(s[i])} at position ${i}; allowed: 0-9 A-Z space $ % * + - . /`);
    }
  }
  let full = s;
  if (!(s.length >= 2 && s.startsWith('*') && s.endsWith('*'))) {
    if (s.includes('*')) throw new Error("CODE39: '*' is only allowed as start/stop character at both ends");
    full = '*' + s + '*';
  } else if (s.slice(1, -1).includes('*')) {
    throw new Error("CODE39: '*' is only allowed as start/stop character at both ends");
  }
  const parts: string[] = [];
  for (const c of full) parts.push(nwToModules(CODE39[c]!));
  return { modules: parts.join('0'), hri: full };
}

// ---------------------------------------------------------------------------
// ITF (Interleaved 2 of 5; 5 elements per digit, '1' = wide)

const ITF_DIGITS = ['00110', '10001', '01001', '11000', '00101', '10100', '01100', '00011', '10010', '01010'];

function encodeItf(s: string): BarcodeResult {
  requireDigits('ITF', s);
  if (s.length === 0 || s.length % 2 !== 0) {
    throw new Error(`ITF: an even, non-zero number of digits is required, got ${s.length}`);
  }
  let modules = '1010';
  for (let i = 0; i < s.length; i += 2) {
    const bars = ITF_DIGITS[Number(s[i])]!;
    const spaces = ITF_DIGITS[Number(s[i + 1])]!;
    let pattern = '';
    for (let k = 0; k < 5; k++) pattern += bars[k]! + spaces[k]!;
    modules += nwToModules(pattern);
  }
  modules += '11101';
  return { modules, hri: s };
}

// ---------------------------------------------------------------------------
// CODABAR (NW-7; 7 elements: b s b s b s b; '1' = wide)

const CODABAR: Record<string, string> = {
  '0': '0000011', '1': '0000110', '2': '0001001', '3': '1100000', '4': '0010010',
  '5': '1000010', '6': '0100001', '7': '0100100', '8': '0110000', '9': '1001000',
  '-': '0001100', $: '0011000', ':': '1000101', '/': '1010001', '.': '1010100',
  '+': '0010101', A: '0011010', B: '0101001', C: '0001011', D: '0001110',
};

function encodeCodabar(s: string): BarcodeResult {
  if (s.length < 2) throw new Error('CODABAR: data needs at least a start and a stop character (A-D)');
  const upper = s.toUpperCase();
  const isStartStop = (c: string): boolean => c >= 'A' && c <= 'D';
  if (!isStartStop(upper[0]!)) throw new Error(`CODABAR: first character must be a start character A-D, got ${JSON.stringify(s[0])}`);
  if (!isStartStop(upper[upper.length - 1]!)) {
    throw new Error(`CODABAR: last character must be a stop character A-D, got ${JSON.stringify(s[s.length - 1])}`);
  }
  for (let i = 1; i < upper.length - 1; i++) {
    const c = upper[i]!;
    if (!(c in CODABAR) || isStartStop(c)) {
      throw new Error(`CODABAR: invalid character ${JSON.stringify(s[i])} at position ${i}; allowed: 0-9 - $ : / . +`);
    }
  }
  const parts: string[] = [];
  for (const c of upper) parts.push(nwToModules(CODABAR[c]!));
  return { modules: parts.join('0'), hri: s };
}

// ---------------------------------------------------------------------------
// CODE93 (9 modules per character, 3 bars + 3 spaces)

const CODE93_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%';
/** Patterns for values 0..46 (43..46 are the shift characters ($) (%) (/) (+)), then start/stop '*'. */
const CODE93_PATTERNS = [
  '100010100', '101001000', '101000100', '101000010', '100101000', '100100100', '100100010', '101010000',
  '100010010', '100001010', '110101000', '110100100', '110100010', '110010100', '110010010', '110001010',
  '101101000', '101100100', '101100010', '100110100', '100011010', '101011000', '101001100', '101000110',
  '100101100', '100010110', '110110100', '110110010', '110101100', '110100110', '110010110', '110011010',
  '101101100', '101100110', '100110110', '100111010', '100101110', '111010100', '111010010', '111001010',
  '101101110', '101110110', '110101110', '100100110', '111011010', '111010110', '100110010',
];
const CODE93_START_STOP = '101011110';

function code93Check(values: number[], maxWeight: number): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    const weight = ((values.length - 1 - i) % maxWeight) + 1;
    sum += values[i]! * weight;
  }
  return sum % 47;
}

function encodeCode93(s: string): BarcodeResult {
  if (s.length === 0) throw new Error('CODE93: data must not be empty');
  const values: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const v = CODE93_CHARS.indexOf(s[i]!);
    if (v < 0) throw new Error(`CODE93: invalid character ${JSON.stringify(s[i])} at position ${i}; allowed: 0-9 A-Z - . space $ / + %`);
    values.push(v);
  }
  values.push(code93Check(values, 20));
  values.push(code93Check(values, 15));
  let modules = CODE93_START_STOP;
  for (const v of values) modules += CODE93_PATTERNS[v];
  modules += CODE93_START_STOP + '1';
  return { modules, hri: s };
}

// ---------------------------------------------------------------------------
// CODE128 (6 elements, 11 modules per symbol; stop has 7 elements / 13 modules)

const CODE128_WIDTHS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

type CodeSet = 'A' | 'B' | 'C';
const START_VALUE: Record<CodeSet, number> = { A: 103, B: 104, C: 105 };
const CODE128_STOP = 106;

function encodeCode128(data: Uint8Array): BarcodeResult {
  let bytes = data;
  let warning: string | undefined;
  if (bytes.length === 0 || bytes[0] !== 0x7b) {
    const prefixed = new Uint8Array(bytes.length + 2);
    prefixed[0] = 0x7b;
    prefixed[1] = 0x42; // 'B'
    prefixed.set(bytes, 2);
    bytes = prefixed;
    warning = 'CODE128 data without code set selector; assumed {B';
  }
  if (bytes.length < 2) throw new Error('CODE128: data must start with a code set selector {A, {B or {C');
  const first = String.fromCharCode(bytes[1]!);
  if (first !== 'A' && first !== 'B' && first !== 'C') {
    throw new Error(`CODE128: data must start with a code set selector {A, {B or {C, got {${first}`);
  }
  let set: CodeSet = first;
  const values: number[] = [START_VALUE[set]];
  let hri = '';
  let shiftPending = false;
  let dataSymbols = 0;

  const encodeChar = (b: number, cs: 'A' | 'B', pos: number): void => {
    if (cs === 'A') {
      if (b > 95) throw new Error(`CODE128: byte 0x${b.toString(16).padStart(2, '0')} at position ${pos} is not in code set A (0x00-0x5F)`);
      values.push(b < 32 ? b + 64 : b - 32);
    } else {
      if (b < 32 || b > 127) {
        throw new Error(`CODE128: byte 0x${b.toString(16).padStart(2, '0')} at position ${pos} is not in code set B (0x20-0x7F)`);
      }
      values.push(b - 32);
    }
    if (b >= 32 && b < 127) hri += String.fromCharCode(b);
    dataSymbols++;
  };

  for (let i = 2; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0x7b) {
      if (i + 1 >= bytes.length) throw new Error(`CODE128: dangling '{' at end of data (position ${i})`);
      const code = String.fromCharCode(bytes[++i]!);
      if (code === '{') {
        if (set === 'C') throw new Error(`CODE128: literal '{' is not available in code set C (position ${i - 1})`);
        encodeChar(0x7b, shiftPending ? (set === 'A' ? 'B' : 'A') : set, i - 1);
        shiftPending = false;
        continue;
      }
      if (shiftPending) throw new Error(`CODE128: {${code} cannot follow SHIFT (position ${i - 1}); SHIFT must be followed by a data character`);
      switch (code) {
        case 'A':
        case 'B':
        case 'C':
          if (code !== set) {
            values.push(code === 'A' ? 101 : code === 'B' ? 100 : 99);
            set = code;
          }
          break;
        case 'S':
          if (set === 'C') throw new Error(`CODE128: SHIFT ({S) is not allowed in code set C (position ${i - 1})`);
          values.push(98);
          shiftPending = true;
          break;
        case '1':
          values.push(102);
          break;
        case '2':
        case '3':
        case '4':
          if (set === 'C') throw new Error(`CODE128: FNC${code} ({${code}) is not allowed in code set C (position ${i - 1})`);
          values.push(code === '2' ? 97 : code === '3' ? 96 : set === 'A' ? 101 : 100);
          break;
        default:
          throw new Error(`CODE128: unknown escape sequence {${code} at position ${i - 1}; use {A {B {C {S {1 {2 {3 {4 or {{`);
      }
      continue;
    }
    if (shiftPending) {
      encodeChar(b, set === 'A' ? 'B' : 'A', i);
      shiftPending = false;
    } else if (set === 'C') {
      if (b > 99) throw new Error(`CODE128: byte ${b} at position ${i} is out of range for code set C (0-99)`);
      values.push(b);
      hri += String(b).padStart(2, '0');
      dataSymbols++;
    } else {
      encodeChar(b, set, i);
    }
  }
  if (shiftPending) throw new Error('CODE128: SHIFT ({S) at end of data must be followed by a character');
  if (dataSymbols === 0) throw new Error('CODE128: no data characters to encode');

  let checksum = values[0]!;
  for (let i = 1; i < values.length; i++) checksum += values[i]! * i;
  values.push(checksum % 103);
  values.push(CODE128_STOP);

  let modules = '';
  for (const v of values) modules += widthsToModules(CODE128_WIDTHS[v]!);
  const result: BarcodeResult = { modules, hri };
  if (warning) result.warning = warning;
  return result;
}

// ---------------------------------------------------------------------------
// Public API

/** Encodes `data` (raw `GS k` payload bytes) into bar/space modules. Throws on invalid data. */
export function encodeBarcode(symbology: BarcodeSymbology, data: Uint8Array): BarcodeResult {
  if (symbology === 'CODE128') return encodeCode128(data);
  for (let i = 0; i < data.length; i++) {
    if (data[i]! >= 0x80) throw new Error(`${symbology}: invalid byte 0x${data[i]!.toString(16)} at position ${i} in ${describe(data)}`);
  }
  const s = toAscii(data);
  switch (symbology) {
    case 'UPC-A':
      return encodeUpcA(s);
    case 'UPC-E':
      return encodeUpcE(s);
    case 'EAN13':
      return encodeEan13(s);
    case 'EAN8':
      return encodeEan8(s);
    case 'CODE39':
      return encodeCode39(s);
    case 'ITF':
      return encodeItf(s);
    case 'CODABAR':
      return encodeCodabar(s);
    case 'CODE93':
      return encodeCode93(s);
    default:
      throw new Error(`Unsupported barcode symbology: ${String(symbology)}`);
  }
}

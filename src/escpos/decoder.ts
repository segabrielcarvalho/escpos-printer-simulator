/**
 * Incremental ESC/POS decoder.
 *
 * Bytes are fed as they arrive from the network. Complete commands are decoded
 * immediately (so real-time status requests can be answered while the job is
 * still being received); incomplete commands wait for more data. Calling
 * `finish()` flushes the pending line and returns the rendered document.
 *
 * Unknown or unsupported commands never abort decoding: they are recorded in
 * the command log with their raw bytes and decoding continues.
 */
import { encodeBarcode, type BarcodeSymbology } from './barcode.ts';
import { codePageForEscT, decodeByte, findCodePage, type CodePageDef } from './codepages.ts';
import type {
  Align,
  Block,
  CommandKind,
  CommandLogEntry,
  ImageBlock,
  LineBlock,
  RenderedDocument,
  TextSegment,
  TextStyle,
} from './model.ts';
import { encodeQr, type QrEcLevel } from './qrcode.ts';
import { renderText } from './text.ts';

const ESC = 0x1b;
const GS = 0x1d;
const FS = 0x1c;
const DLE = 0x10;
const LF = 0x0a;
const CR = 0x0d;
const HT = 0x09;
const FF = 0x0c;
const CAN = 0x18;

/** Returned by a command handler when more bytes are needed. */
const NEED_MORE = -1;

export const FONT_A = { width: 12, height: 24 } as const;
export const FONT_B = { width: 9, height: 17 } as const;
export const DEFAULT_LINE_SPACING = 30;

export interface DecoderOptions {
  /** Paper width in millimetres (58 or 80 typically). */
  paperWidthMm: number;
  /** Printable width in dots. */
  dotsWidth: number;
  /** Font A columns (informational; used for the plain-text rendition). */
  columns: number;
  /** Code page active after power-on / ESC @ (e.g. "cp437", "cp850", "cp860"). */
  codePage: string;
  /** Maximum number of command-log entries kept (default 5000). */
  maxCommandLog?: number;
}

/** Real-time / transmit requests a host can send. The printer must answer some of them. */
export type HostRequest =
  | { kind: 'DLE EOT'; n: number; a?: number }
  | { kind: 'GS r'; n: number }
  | { kind: 'GS I'; n: number }
  | { kind: 'GS a'; n: number }
  | { kind: 'DLE ENQ'; n: number }
  | { kind: 'drawer'; pin: 2 | 5 }
  | { kind: 'ESC @' };

export type HostRequestHandler = (request: HostRequest) => void;

interface BarcodeParams {
  height: number;
  moduleWidth: number;
  hriPosition: 'none' | 'above' | 'below' | 'both';
  hriFont: 'A' | 'B';
}

interface QrParams {
  model: number;
  moduleSize: number;
  ecLevel: QrEcLevel;
  data: Uint8Array | null;
}

interface PendingBand {
  x: number;
  width: number;
  height: number;
  scaleX: number;
  scaleY: number;
  bits: Uint8Array;
}

interface StoredGraphic {
  width: number;
  height: number;
  scaleX: number;
  scaleY: number;
  bits: Uint8Array;
}

function defaultStyle(): TextStyle {
  return {
    font: 'A',
    bold: false,
    underline: 0,
    invert: false,
    width: 1,
    height: 1,
    upsideDown: false,
    rotate90: false,
    red: false,
  };
}

function sameStyle(a: TextStyle, b: TextStyle): boolean {
  return (
    a.font === b.font &&
    a.bold === b.bold &&
    a.underline === b.underline &&
    a.invert === b.invert &&
    a.width === b.width &&
    a.height === b.height &&
    a.upsideDown === b.upsideDown &&
    a.rotate90 === b.rotate90 &&
    a.red === b.red
  );
}

export function toHex(bytes: Uint8Array, max = 48): string {
  const shown = bytes.subarray(0, max);
  let out = Array.from(shown, (b) => b.toString(16).padStart(2, '0')).join(' ');
  if (bytes.length > max) out += ` ... (+${bytes.length - max} bytes)`;
  return out;
}

function alignFrom(n: number): Align | undefined {
  if (n === 0 || n === 48) return 'left';
  if (n === 1 || n === 49) return 'center';
  if (n === 2 || n === 50) return 'right';
  return undefined;
}

function bitsToBase64(bits: Uint8Array): string {
  return Buffer.from(bits.buffer, bits.byteOffset, bits.byteLength).toString('base64');
}

function decodePayload(bytes: Uint8Array, page: CodePageDef): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    let s = '';
    for (const b of bytes) s += decodeByte(page, b);
    return s;
  }
}

const BARCODE_A: Record<number, BarcodeSymbology> = {
  0: 'UPC-A', 1: 'UPC-E', 2: 'EAN13', 3: 'EAN8', 4: 'CODE39', 5: 'ITF', 6: 'CODABAR',
};
const BARCODE_B: Record<number, BarcodeSymbology> = {
  65: 'UPC-A', 66: 'UPC-E', 67: 'EAN13', 68: 'EAN8', 69: 'CODE39', 70: 'ITF', 71: 'CODABAR', 72: 'CODE93', 73: 'CODE128',
};
const SYMBOL_2D: Record<number, string> = {
  48: 'PDF417', 49: 'QR Code', 50: 'MaxiCode', 51: 'GS1 DataBar', 52: 'Composite', 53: 'Aztec Code', 54: 'DataMatrix',
};

export class EscPosDecoder {
  private readonly opts: Required<DecoderOptions>;
  private readonly onRequest: HostRequestHandler | undefined;
  private readonly defaultPage: CodePageDef;

  private buffer: Uint8Array = new Uint8Array(0);
  /** Stream offset of buffer[0]. */
  private base = 0;
  private totalBytes = 0;

  private readonly blocks: Block[] = [];
  private readonly commands: CommandLogEntry[] = [];
  private commandsTruncated = false;
  private commandCount = 0;
  private unsupportedCount = 0;
  private statusRequests = 0;

  // printer state
  private page!: CodePageDef;
  private style!: TextStyle;
  private align!: Align;
  private lineSpacing!: number;
  private marginLeft!: number;
  private areaWidth!: number;
  private rightSpacing!: number;
  private tabStops!: number[];
  private barcode!: BarcodeParams;
  private qr!: QrParams;
  private symbolData = new Map<number, Uint8Array>();
  private storedGraphic: StoredGraphic | null = null;
  private downloadedImage: StoredGraphic | null = null;

  // current line
  private segments: TextSegment[] = [];
  private bands: PendingBand[] = [];
  private x = 0;
  private lineAlign: Align | null = null;

  // pending text run for the command log
  private textRunStart = -1;
  private textRunBytes: number[] = [];
  private textRunText = '';

  constructor(options: DecoderOptions, onRequest?: HostRequestHandler) {
    this.opts = { maxCommandLog: 5000, ...options };
    this.onRequest = onRequest;
    this.defaultPage = findCodePage(options.codePage) ?? findCodePage('cp437')!;
    this.reset();
  }

  private reset(): void {
    this.page = this.defaultPage;
    this.style = defaultStyle();
    this.align = 'left';
    this.lineSpacing = DEFAULT_LINE_SPACING;
    this.marginLeft = 0;
    this.areaWidth = this.opts.dotsWidth;
    this.rightSpacing = 0;
    this.tabStops = [];
    for (let i = 1; i <= 32; i++) this.tabStops.push(i * 8 * FONT_A.width);
    this.barcode = { height: 162, moduleWidth: 3, hriPosition: 'none', hriFont: 'A' };
    this.qr = { model: 50, moduleSize: 3, ecLevel: 'L', data: null };
  }

  /** Number of bytes received so far. */
  get bytesReceived(): number {
    return this.totalBytes;
  }

  feed(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    if (this.buffer.length === 0) {
      this.buffer = chunk;
    } else {
      const merged = new Uint8Array(this.buffer.length + chunk.length);
      merged.set(this.buffer, 0);
      merged.set(chunk, this.buffer.length);
      this.buffer = merged;
    }
    this.run();
  }

  finish(): RenderedDocument {
    if (this.buffer.length > 0) {
      this.flushTextRun();
      this.log(this.base, this.buffer, 'incomplete', 'Incomplete command at end of job', 'Truncated command: the connection ended before all parameter bytes arrived');
      this.unsupportedCount++;
      this.base += this.buffer.length;
      this.buffer = new Uint8Array(0);
    }
    this.flushTextRun();
    if (this.segments.length > 0 || this.bands.length > 0) this.printLine();

    const stats = {
      bytes: this.totalBytes,
      commands: this.commandCount,
      unsupported: this.unsupportedCount,
      cuts: 0,
      drawerKicks: 0,
      barcodes: 0,
      qrCodes: 0,
      images: 0,
      statusRequests: this.statusRequests,
    };
    for (const b of this.blocks) {
      if (b.type === 'cut') stats.cuts++;
      else if (b.type === 'drawer') stats.drawerKicks++;
      else if (b.type === 'barcode') stats.barcodes++;
      else if (b.type === 'qr') stats.qrCodes++;
      else if (b.type === 'image') stats.images++;
    }
    const doc: RenderedDocument = {
      paperWidthMm: this.opts.paperWidthMm,
      dotsWidth: this.opts.dotsWidth,
      columns: this.opts.columns,
      blocks: this.blocks,
      commands: this.commands,
      commandsTruncated: this.commandsTruncated,
      text: '',
      stats,
    };
    doc.text = renderText(doc);
    return doc;
  }

  // ---------------------------------------------------------------- plumbing

  private run(): void {
    let pos = 0;
    const buf = this.buffer;
    while (pos < buf.length) {
      const used = this.step(buf, pos);
      if (used === NEED_MORE) break;
      pos += used;
    }
    this.base += pos;
    this.buffer = pos >= buf.length ? new Uint8Array(0) : buf.slice(pos);
  }

  private log(offset: number, bytes: Uint8Array, kind: CommandKind, name: string, description: string): void {
    this.commandCount++;
    if (this.commands.length >= this.opts.maxCommandLog) {
      this.commandsTruncated = true;
      return;
    }
    this.commands.push({ offset, hex: toHex(bytes), name, description, kind });
  }

  private cmd(buf: Uint8Array, pos: number, len: number, name: string, description: string, kind: CommandKind = 'control'): number {
    this.flushTextRun();
    if (kind === 'unsupported') this.unsupportedCount++;
    if (kind === 'status') this.statusRequests++;
    this.log(this.base + pos, buf.subarray(pos, pos + len), kind, name, description);
    return len;
  }

  private unsupported(buf: Uint8Array, pos: number, len: number, name: string, why = 'Not supported by the simulator; ignored'): number {
    return this.cmd(buf, pos, len, name, why, 'unsupported');
  }

  private flushTextRun(): void {
    if (this.textRunStart < 0) return;
    this.commandCount++;
    if (this.commands.length >= this.opts.maxCommandLog) {
      this.commandsTruncated = true;
    } else {
      this.commands.push({
        offset: this.textRunStart,
        hex: toHex(Uint8Array.from(this.textRunBytes)),
        name: 'TEXT',
        description: JSON.stringify(this.textRunText),
        kind: 'text',
      });
    }
    this.textRunStart = -1;
    this.textRunBytes = [];
    this.textRunText = '';
  }

  // ---------------------------------------------------------------- dispatch

  private step(buf: Uint8Array, pos: number): number {
    const b = buf[pos]!;
    if (b >= 0x20) {
      this.printChar(b, pos);
      return 1;
    }
    switch (b) {
      case LF:
        this.printLine();
        return this.cmd(buf, pos, 1, 'LF', 'Print and line feed');
      case CR:
        return this.cmd(buf, pos, 1, 'CR', 'Carriage return (ignored: auto line feed disabled)');
      case HT:
        this.horizontalTab();
        return this.cmd(buf, pos, 1, 'HT', 'Horizontal tab');
      case FF:
        this.printLine();
        return this.cmd(buf, pos, 1, 'FF', 'Form feed (standard mode: print buffer)');
      case CAN:
        return this.cmd(buf, pos, 1, 'CAN', 'Cancel page-mode data (ignored in standard mode)');
      case 0x00:
        return this.cmd(buf, pos, 1, 'NUL', 'Null byte (ignored)');
      case ESC:
        return this.esc(buf, pos);
      case GS:
        return this.gs(buf, pos);
      case FS:
        return this.fs(buf, pos);
      case DLE:
        return this.dle(buf, pos);
      default:
        return this.unsupported(buf, pos, 1, `0x${b.toString(16).padStart(2, '0')}`, 'Unknown control byte; ignored');
    }
  }

  // ---------------------------------------------------------------- text & layout

  private cellWidth(): number {
    const base = this.style.font === 'A' ? FONT_A.width : FONT_B.width;
    return (base + this.rightSpacing) * this.style.width;
  }

  private cellHeight(): number {
    const base = this.style.font === 'A' ? FONT_A.height : FONT_B.height;
    return base * this.style.height;
  }

  private printChar(byte: number, pos: number): void {
    const ch = byte === 0x7f ? ' ' : decodeByte(this.page, byte);
    if (this.textRunStart < 0) this.textRunStart = this.base + pos;
    this.textRunBytes.push(byte);
    this.textRunText += ch;

    const w = this.cellWidth();
    if (this.x + w > this.areaWidth && (this.segments.length > 0 || this.bands.length > 0)) {
      this.printLine(); // automatic wrap, like the printer does when the line buffer is full
    }
    if (this.lineAlign === null) this.lineAlign = this.align;
    const last = this.segments[this.segments.length - 1];
    if (last && sameStyle(last.style, this.style) && last.cellWidth === w && last.x + last.text.length * last.cellWidth === this.x) {
      last.text += ch;
    } else {
      this.segments.push({ x: this.x, text: ch, style: { ...this.style }, cellWidth: w, cellHeight: this.cellHeight() });
    }
    this.x += w;
  }

  private horizontalTab(): void {
    const next = this.tabStops.find((t) => t > this.x);
    if (next !== undefined && next <= this.areaWidth) {
      if (this.lineAlign === null) this.lineAlign = this.align;
      this.x = next;
    }
  }

  /** Prints the line buffer and advances the paper (LF semantics). */
  private printLine(advanceOverride?: number): void {
    this.flushTextRun();
    const hasText = this.segments.length > 0;
    const hasBands = this.bands.length > 0;
    const align = this.lineAlign ?? this.align;
    if (!hasText && !hasBands) {
      this.pushFeed(advanceOverride ?? this.lineSpacing);
    } else {
      let bandHeight = 0;
      for (const band of this.bands) bandHeight = Math.max(bandHeight, band.height * band.scaleY);
      if (hasText) {
        let contentHeight = 0;
        for (const s of this.segments) contentHeight = Math.max(contentHeight, s.cellHeight);
        const lineAdvance = advanceOverride ?? Math.max(this.lineSpacing, contentHeight, bandHeight);
        if (hasBands) {
          this.emitBands(align);
          const line: LineBlock = {
            type: 'line', align, marginLeft: this.marginLeft, areaWidth: this.areaWidth,
            segments: this.segments, advance: Math.max(contentHeight, lineAdvance - bandHeight), contentHeight,
          };
          this.blocks.push(line);
        } else {
          this.blocks.push({
            type: 'line', align, marginLeft: this.marginLeft, areaWidth: this.areaWidth,
            segments: this.segments, advance: lineAdvance, contentHeight,
          });
        }
      } else {
        this.emitBands(align);
        const advance = advanceOverride ?? Math.max(this.lineSpacing, bandHeight);
        if (advance > bandHeight) this.pushFeed(advance - bandHeight);
      }
    }
    this.segments = [];
    this.bands = [];
    this.x = 0;
    this.lineAlign = null;
  }

  private pushFeed(dots: number): void {
    if (dots <= 0) return;
    const last = this.blocks[this.blocks.length - 1];
    if (last && last.type === 'feed') last.dots += dots;
    else this.blocks.push({ type: 'feed', dots });
  }

  /** Merges ESC * column bands of the current line into one image block. */
  private emitBands(align: Align): void {
    if (this.bands.length === 0) return;
    // Bands on the same line share scale in practice; combine them horizontally at native resolution.
    const scaleX = this.bands[0]!.scaleX;
    const scaleY = this.bands[0]!.scaleY;
    const left = Math.min(...this.bands.map((b) => b.x));
    const right = Math.max(...this.bands.map((b) => b.x + b.width * b.scaleX));
    const width = Math.max(1, Math.ceil((right - left) / scaleX));
    const height = Math.max(...this.bands.map((b) => b.height));
    const rowBytes = Math.ceil(width / 8);
    const bits = new Uint8Array(rowBytes * height);
    for (const band of this.bands) {
      const bandRowBytes = Math.ceil(band.width / 8);
      const ox = Math.round((band.x - left) / scaleX);
      for (let y = 0; y < band.height; y++) {
        for (let x = 0; x < band.width; x++) {
          if (band.bits[y * bandRowBytes + (x >> 3)]! & (0x80 >> (x & 7))) {
            const tx = ox + x;
            if (tx < width) bits[y * rowBytes + (tx >> 3)]! |= 0x80 >> (tx & 7);
          }
        }
      }
    }
    const block: ImageBlock = {
      type: 'image', width, height, scaleX, scaleY, bitmap: bitsToBase64(bits),
      align: left > 0 ? 'left' : align, marginLeft: this.marginLeft + left, areaWidth: this.areaWidth, source: 'ESC *',
    };
    this.blocks.push(block);
  }

  private pushImage(g: StoredGraphic, source: ImageBlock['source']): void {
    this.blocks.push({
      type: 'image', width: g.width, height: g.height, scaleX: g.scaleX, scaleY: g.scaleY,
      bitmap: bitsToBase64(g.bits), align: this.align, marginLeft: this.marginLeft, areaWidth: this.areaWidth, source,
    });
  }

  // ---------------------------------------------------------------- ESC

  private esc(buf: Uint8Array, pos: number): number {
    if (pos + 1 >= buf.length) return NEED_MORE;
    const c = buf[pos + 1]!;
    const has = (n: number): boolean => pos + n <= buf.length;
    const p = (i: number): number => buf[pos + i]!;
    const ch = String.fromCharCode(c);
    const name = c >= 0x20 && c < 0x7f ? `ESC ${ch}` : `ESC 0x${c.toString(16).padStart(2, '0')}`;

    switch (c) {
      case 0x40: { // ESC @
        const discarded = this.segments.length > 0 || this.bands.length > 0;
        this.flushTextRun();
        this.segments = [];
        this.bands = [];
        this.x = 0;
        this.lineAlign = null;
        this.reset();
        this.onRequest?.({ kind: 'ESC @' });
        return this.cmd(buf, pos, 2, name, discarded ? 'Initialize printer (unprinted line buffer discarded)' : 'Initialize printer');
      }
      case 0x21: { // ESC ! n
        if (!has(3)) return NEED_MORE;
        const n = p(2);
        this.style.font = n & 0x01 ? 'B' : 'A';
        this.style.bold = (n & 0x08) !== 0;
        this.style.height = n & 0x10 ? 2 : 1;
        this.style.width = n & 0x20 ? 2 : 1;
        this.style.underline = n & 0x80 ? 1 : 0;
        const parts = [`font ${this.style.font}`];
        if (this.style.bold) parts.push('bold');
        if (this.style.height > 1) parts.push('double height');
        if (this.style.width > 1) parts.push('double width');
        if (this.style.underline) parts.push('underline');
        return this.cmd(buf, pos, 3, name, `Select print mode: ${parts.join(', ')}`);
      }
      case 0x45: // ESC E n
      case 0x47: { // ESC G n
        if (!has(3)) return NEED_MORE;
        this.style.bold = (p(2) & 1) === 1;
        const what = c === 0x45 ? 'Emphasized (bold)' : 'Double-strike';
        return this.cmd(buf, pos, 3, name, `${what}: ${this.style.bold ? 'on' : 'off'}`);
      }
      case 0x2d: { // ESC - n
        if (!has(3)) return NEED_MORE;
        const n = p(2);
        const u = n === 1 || n === 49 ? 1 : n === 2 || n === 50 ? 2 : 0;
        this.style.underline = u;
        return this.cmd(buf, pos, 3, name, `Underline: ${u === 0 ? 'off' : `${u}-dot`}`);
      }
      case 0x4d: { // ESC M n
        if (!has(3)) return NEED_MORE;
        const n = p(2);
        if (n === 0 || n === 48) this.style.font = 'A';
        else if (n === 1 || n === 49 || n === 2 || n === 50) this.style.font = 'B';
        else return this.unsupported(buf, pos, 3, name, `Character font ${n} not available; ignored`);
        return this.cmd(buf, pos, 3, name, `Character font ${this.style.font}${n === 2 || n === 50 ? ' (font C drawn as B)' : ''}`);
      }
      case 0x61: { // ESC a n
        if (!has(3)) return NEED_MORE;
        const a = alignFrom(p(2));
        if (!a) return this.unsupported(buf, pos, 3, name, `Invalid justification ${p(2)}; ignored`);
        this.align = a;
        return this.cmd(buf, pos, 3, name, `Justification: ${a}`);
      }
      case 0x74: { // ESC t n
        if (!has(3)) return NEED_MORE;
        const page = codePageForEscT(p(2));
        if (!page) return this.unsupported(buf, pos, 3, name, `Code page table ${p(2)} not available; keeping ${this.page.label}`);
        this.page = page;
        return this.cmd(buf, pos, 3, name, `Character code table: ${page.label}`);
      }
      case 0x52: // ESC R n
        if (!has(3)) return NEED_MORE;
        return this.cmd(buf, pos, 3, name, `International character set ${p(2)} (noted; ASCII substitutions not applied)`);
      case 0x64: { // ESC d n
        if (!has(3)) return NEED_MORE;
        const n = p(2);
        const hadContent = this.segments.length > 0 || this.bands.length > 0;
        this.flushTextRun();
        if (hadContent) this.printLine();
        this.pushFeed((hadContent ? Math.max(0, n - 1) : n) * this.lineSpacing);
        return this.cmd(buf, pos, 3, name, `Print and feed ${n} line(s)`);
      }
      case 0x4a: { // ESC J n
        if (!has(3)) return NEED_MORE;
        this.flushTextRun();
        this.printLine(p(2));
        return this.cmd(buf, pos, 3, name, `Print and feed ${p(2)} dots`);
      }
      case 0x65: // ESC e n
      case 0x4b: // ESC K n
        if (!has(3)) return NEED_MORE;
        this.flushTextRun();
        if (this.segments.length > 0) this.printLine();
        return this.cmd(buf, pos, 3, name, `Print and reverse feed ${p(2)} ${c === 0x65 ? 'lines' : 'dots'} (reverse feed not drawn)`);
      case 0x32: // ESC 2
        this.lineSpacing = DEFAULT_LINE_SPACING;
        return this.cmd(buf, pos, 2, name, 'Default line spacing');
      case 0x33: // ESC 3 n
        if (!has(3)) return NEED_MORE;
        this.lineSpacing = p(2);
        return this.cmd(buf, pos, 3, name, `Line spacing: ${p(2)} dots`);
      case 0x20: // ESC SP n
        if (!has(3)) return NEED_MORE;
        this.rightSpacing = p(2);
        return this.cmd(buf, pos, 3, name, `Right-side character spacing: ${p(2)} dots`);
      case 0x24: { // ESC $ nL nH
        if (!has(4)) return NEED_MORE;
        const v = p(2) + p(3) * 256;
        if (v <= this.areaWidth) {
          if (this.lineAlign === null) this.lineAlign = this.align;
          this.x = v;
        }
        return this.cmd(buf, pos, 4, name, `Absolute print position: ${v} dots`);
      }
      case 0x5c: { // ESC \ nL nH
        if (!has(4)) return NEED_MORE;
        let v = p(2) + p(3) * 256;
        if (v > 32767) v -= 65536;
        const nx = this.x + v;
        if (nx >= 0 && nx <= this.areaWidth) {
          if (this.lineAlign === null) this.lineAlign = this.align;
          this.x = nx;
        }
        return this.cmd(buf, pos, 4, name, `Relative print position: ${v} dots`);
      }
      case 0x44: { // ESC D n1..nk NUL
        let end = pos + 2;
        while (end < buf.length && buf[end] !== 0 && end - pos - 2 < 32) end++;
        if (end >= buf.length) return NEED_MORE;
        const cols = Array.from(buf.subarray(pos + 2, end));
        const unit = (FONT_A.width + this.rightSpacing) * this.style.width;
        this.tabStops = cols.map((n) => n * unit);
        const len = buf[end] === 0 ? end - pos + 1 : end - pos;
        return this.cmd(buf, pos, len, name, cols.length ? `Horizontal tab positions: ${cols.join(', ')}` : 'Clear horizontal tab positions');
      }
      case 0x7b: // ESC { n
        if (!has(3)) return NEED_MORE;
        this.style.upsideDown = (p(2) & 1) === 1;
        return this.cmd(buf, pos, 3, name, `Upside-down printing: ${this.style.upsideDown ? 'on' : 'off'}`);
      case 0x56: { // ESC V n
        if (!has(3)) return NEED_MORE;
        const n = p(2);
        this.style.rotate90 = n === 1 || n === 49 || n === 2 || n === 50;
        return this.cmd(buf, pos, 3, name, `90-degree rotation: ${this.style.rotate90 ? 'on' : 'off'}`);
      }
      case 0x72: // ESC r n
        if (!has(3)) return NEED_MORE;
        this.style.red = (p(2) & 1) === 1;
        return this.cmd(buf, pos, 3, name, `Print colour: ${this.style.red ? 'second colour (red)' : 'black'}`);
      case 0x70: { // ESC p m t1 t2
        if (!has(5)) return NEED_MORE;
        const m = p(2);
        const pin: 2 | 5 = m === 1 || m === 49 ? 5 : 2;
        this.flushTextRun();
        this.blocks.push({ type: 'drawer', pin, onMs: p(3) * 2, offMs: p(4) * 2 });
        this.onRequest?.({ kind: 'drawer', pin });
        return this.cmd(buf, pos, 5, name, `Generate pulse (cash drawer) on pin ${pin}: on ${p(3) * 2} ms, off ${p(4) * 2} ms`);
      }
      case 0x42: { // ESC B n t (buzzer on many Epson-compatible printers)
        if (!has(4)) return NEED_MORE;
        this.blocks.push({ type: 'beep', times: p(2), durationMs: p(3) * 50 });
        return this.cmd(buf, pos, 4, name, `Buzzer: ${p(2)} time(s), ${p(3) * 50} ms`);
      }
      case 0x69: // ESC i
      case 0x6d: { // ESC m
        this.flushTextRun();
        if (this.segments.length > 0 || this.bands.length > 0) this.printLine();
        const partial = c === 0x6d;
        this.blocks.push({ type: 'cut', partial, feedDots: 0 });
        return this.cmd(buf, pos, 2, name, partial ? 'Partial cut (legacy)' : 'Full cut (legacy)');
      }
      case 0x2a: { // ESC * m nL nH d
        if (!has(5)) return NEED_MORE;
        const m = p(2);
        const n = p(3) + p(4) * 256;
        const dots24 = m === 32 || m === 33;
        if (m !== 0 && m !== 1 && !dots24) return this.unsupported(buf, pos, 5, name, `Bit-image mode ${m} unknown; header skipped`);
        const len = 5 + n * (dots24 ? 3 : 1);
        if (!has(len)) return NEED_MORE;
        const height = dots24 ? 24 : 8;
        const colBytes = dots24 ? 3 : 1;
        const rowBytes = Math.ceil(n / 8);
        const bits = new Uint8Array(rowBytes * height);
        for (let x = 0; x < n; x++) {
          for (let k = 0; k < colBytes; k++) {
            const v = buf[pos + 5 + x * colBytes + k]!;
            for (let bit = 0; bit < 8; bit++) {
              if (v & (0x80 >> bit)) {
                const y = k * 8 + bit;
                bits[y * rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
              }
            }
          }
        }
        const scaleX = m === 0 || m === 32 ? 2 : 1;
        const scaleY = dots24 ? 1 : 3;
        if (this.lineAlign === null) this.lineAlign = this.align;
        this.flushTextRun();
        this.bands.push({ x: this.x, width: n, height, scaleX, scaleY, bits });
        this.x += n * scaleX;
        return this.cmd(buf, pos, len, name, `Bit image: ${n} columns, ${height}-dot, ${scaleX === 2 ? 'single' : 'double'} density`);
      }
      case 0x28: { // ESC ( fn pL pH ...
        if (!has(5)) return NEED_MORE;
        const fn = p(2);
        const len = 5 + p(3) + p(4) * 256;
        if (!has(len)) return NEED_MORE;
        if (fn === 0x41 && len >= 8) { // ESC ( A: beeper
          const times = p(7) ?? 1;
          this.blocks.push({ type: 'beep', times, durationMs: 0 });
          return this.cmd(buf, pos, len, 'ESC ( A', `Beeper: ${times} time(s)`);
        }
        return this.unsupported(buf, pos, len, `ESC ( ${String.fromCharCode(fn)}`);
      }
      case 0x3d: // ESC = n
        if (!has(3)) return NEED_MORE;
        return this.cmd(buf, pos, 3, name, `Select peripheral device: ${p(2)}`);
      case 0x63: { // ESC c 3/4/5 n
        if (!has(4)) return NEED_MORE;
        const what: Record<number, string> = { 0x33: 'paper sensors for paper-end signal', 0x34: 'paper sensors to stop printing', 0x35: 'panel buttons' };
        return this.cmd(buf, pos, 4, `ESC c ${String.fromCharCode(p(2))}`, `Configure ${what[p(2)] ?? 'unknown option'}: ${p(3)}`);
      }
      case 0x25: // ESC % n
      case 0x3f: // ESC ? n
      case 0x55: // ESC U n
      case 0x75: // ESC u n
      case 0x54: // ESC T n
        if (!has(3)) return NEED_MORE;
        if (c === 0x75) return this.cmd(buf, pos, 3, name, 'Transmit peripheral device status (no response)', 'status');
        return this.unsupported(buf, pos, 3, name);
      case 0x76: // ESC v
        return this.cmd(buf, pos, 2, name, 'Transmit paper sensor status (no response)', 'status');
      case 0x26: { // ESC & y c1 c2 [x d1...d(y*x)]...
        if (!has(5)) return NEED_MORE;
        const y = p(2);
        const count = Math.max(0, p(4) - p(3) + 1);
        let q = pos + 5;
        for (let i = 0; i < count; i++) {
          if (q >= buf.length) return NEED_MORE;
          q += 1 + y * buf[q]!;
        }
        if (q > buf.length) return NEED_MORE;
        return this.unsupported(buf, pos, q - pos, name, 'User-defined characters are not rendered; definition skipped');
      }
      case 0x57: // ESC W (page mode area)
        if (!has(10)) return NEED_MORE;
        return this.unsupported(buf, pos, 10, name, 'Page mode is not supported; ignored');
      case 0x4c: // ESC L
      case 0x53: // ESC S
      case 0x0c: // ESC FF
        return this.unsupported(buf, pos, 2, name, 'Page mode is not supported; ignored');
      default:
        return this.unsupported(buf, pos, 2, name, 'Unknown ESC command; skipped 2 bytes');
    }
  }

  // ---------------------------------------------------------------- GS

  private gs(buf: Uint8Array, pos: number): number {
    if (pos + 1 >= buf.length) return NEED_MORE;
    const c = buf[pos + 1]!;
    const has = (n: number): boolean => pos + n <= buf.length;
    const p = (i: number): number => buf[pos + i]!;
    const name = c >= 0x20 && c < 0x7f ? `GS ${String.fromCharCode(c)}` : `GS 0x${c.toString(16).padStart(2, '0')}`;

    switch (c) {
      case 0x21: { // GS ! n
        if (!has(3)) return NEED_MORE;
        const n = p(2);
        const w = ((n >> 4) & 0x07) + 1;
        const h = (n & 0x07) + 1;
        this.style.width = w;
        this.style.height = h;
        return this.cmd(buf, pos, 3, name, `Character size: width x${w}, height x${h}`);
      }
      case 0x42: // GS B n
        if (!has(3)) return NEED_MORE;
        this.style.invert = (p(2) & 1) === 1;
        return this.cmd(buf, pos, 3, name, `White/black reverse: ${this.style.invert ? 'on' : 'off'}`);
      case 0x56: { // GS V m [n]
        if (!has(3)) return NEED_MORE;
        const m = p(2);
        let len = 3;
        let feed = 0;
        let partial: boolean;
        let desc: string;
        if (m === 0 || m === 48 || m === 1 || m === 49) {
          partial = m === 1 || m === 49;
          desc = partial ? 'Partial cut' : 'Full cut';
        } else if (m === 65 || m === 66 || m === 97 || m === 98 || m === 103 || m === 104) {
          if (!has(4)) return NEED_MORE;
          len = 4;
          feed = p(3);
          partial = m === 66 || m === 98 || m === 104;
          desc = `Feed ${feed} dots and ${partial ? 'partial' : 'full'} cut`;
        } else {
          return this.unsupported(buf, pos, 3, name, `Cut mode ${m} unknown; ignored`);
        }
        this.flushTextRun();
        if (this.segments.length > 0 || this.bands.length > 0) this.printLine();
        this.blocks.push({ type: 'cut', partial, feedDots: feed });
        return this.cmd(buf, pos, len, name, desc);
      }
      case 0x4c: { // GS L nL nH
        if (!has(4)) return NEED_MORE;
        const v = p(2) + p(3) * 256;
        this.marginLeft = Math.min(v, this.opts.dotsWidth - FONT_A.width);
        this.areaWidth = Math.min(this.areaWidth, this.opts.dotsWidth - this.marginLeft);
        return this.cmd(buf, pos, 4, name, `Left margin: ${v} dots`);
      }
      case 0x57: { // GS W nL nH
        if (!has(4)) return NEED_MORE;
        const v = p(2) + p(3) * 256;
        this.areaWidth = Math.max(FONT_A.width, Math.min(v, this.opts.dotsWidth - this.marginLeft));
        return this.cmd(buf, pos, 4, name, `Print area width: ${v} dots`);
      }
      case 0x68: // GS h n
        if (!has(3)) return NEED_MORE;
        this.barcode.height = Math.max(1, p(2));
        return this.cmd(buf, pos, 3, name, `Barcode height: ${this.barcode.height} dots`);
      case 0x77: // GS w n
        if (!has(3)) return NEED_MORE;
        this.barcode.moduleWidth = Math.min(6, Math.max(1, p(2)));
        return this.cmd(buf, pos, 3, name, `Barcode module width: ${this.barcode.moduleWidth} dots`);
      case 0x48: { // GS H n
        if (!has(3)) return NEED_MORE;
        const positions = ['none', 'above', 'below', 'both'] as const;
        this.barcode.hriPosition = positions[p(2) % 48] ?? 'none';
        return this.cmd(buf, pos, 3, name, `HRI position: ${this.barcode.hriPosition}`);
      }
      case 0x66: // GS f n
        if (!has(3)) return NEED_MORE;
        this.barcode.hriFont = p(2) % 48 === 1 ? 'B' : 'A';
        return this.cmd(buf, pos, 3, name, `HRI font: ${this.barcode.hriFont}`);
      case 0x6b: // GS k
        return this.barcodeCommand(buf, pos);
      case 0x28: // GS ( X pL pH ...
        return this.gsParen(buf, pos);
      case 0x38: { // GS 8 L p1 p2 p3 p4 m fn ...
        if (!has(7)) return NEED_MORE;
        if (p(2) !== 0x4c) return this.unsupported(buf, pos, 2, `GS 8 ${String.fromCharCode(p(2))}`, 'Unknown GS 8 command; skipped 2 bytes');
        const size = p(3) + p(4) * 256 + p(5) * 65536 + p(6) * 16777216;
        const len = 7 + size;
        if (!has(len)) return NEED_MORE;
        return this.graphics(buf, pos, pos + 7, size, 'GS 8 L', len);
      }
      case 0x76: { // GS v 0 m xL xH yL yH d
        if (!has(8)) return NEED_MORE;
        if (p(2) !== 0x30) return this.unsupported(buf, pos, 3, `GS v ${String.fromCharCode(p(2))}`, 'Unknown GS v command; skipped 3 bytes');
        const m = p(3);
        const xBytes = p(4) + p(5) * 256;
        const yDots = p(6) + p(7) * 256;
        const len = 8 + xBytes * yDots;
        if (!has(len)) return NEED_MORE;
        this.flushTextRun();
        if (this.segments.length > 0 || this.bands.length > 0) this.printLine();
        const scaleX = m === 1 || m === 49 || m === 3 || m === 51 ? 2 : 1;
        const scaleY = m === 2 || m === 50 || m === 3 || m === 51 ? 2 : 1;
        const g: StoredGraphic = { width: xBytes * 8, height: yDots, scaleX, scaleY, bits: buf.slice(pos + 8, pos + len) };
        this.pushImage(g, 'GS v 0');
        return this.cmd(buf, pos, len, 'GS v 0', `Raster bit image: ${xBytes * 8}x${yDots} dots${scaleX > 1 || scaleY > 1 ? ` (scale ${scaleX}x${scaleY})` : ''}`);
      }
      case 0x2a: { // GS * x y d (define downloaded bit image)
        if (!has(4)) return NEED_MORE;
        const xs = p(2);
        const ys = p(3);
        const len = 4 + xs * ys * 8;
        if (!has(len)) return NEED_MORE;
        // Column format: x*8 columns, each column has y bytes (y*8 dots) top to bottom.
        const width = xs * 8;
        const height = ys * 8;
        const rowBytes = Math.ceil(width / 8);
        const bits = new Uint8Array(rowBytes * height);
        for (let col = 0; col < width; col++) {
          for (let k = 0; k < ys; k++) {
            const v = buf[pos + 4 + col * ys + k]!;
            for (let bit = 0; bit < 8; bit++) {
              if (v & (0x80 >> bit)) {
                const y = k * 8 + bit;
                bits[y * rowBytes + (col >> 3)]! |= 0x80 >> (col & 7);
              }
            }
          }
        }
        this.downloadedImage = { width, height, scaleX: 1, scaleY: 1, bits };
        return this.cmd(buf, pos, len, name, `Define downloaded bit image: ${width}x${height} dots`);
      }
      case 0x2f: { // GS / m
        if (!has(3)) return NEED_MORE;
        if (!this.downloadedImage) return this.unsupported(buf, pos, 3, name, 'Print downloaded bit image: no image defined; ignored');
        const m = p(2);
        this.flushTextRun();
        if (this.segments.length > 0) this.printLine();
        const g = { ...this.downloadedImage, scaleX: m === 1 || m === 49 || m === 3 || m === 51 ? 2 : 1, scaleY: m === 2 || m === 50 || m === 3 || m === 51 ? 2 : 1 };
        this.pushImage(g, 'GS v 0');
        return this.cmd(buf, pos, 3, name, 'Print downloaded bit image');
      }
      case 0x72: { // GS r n
        if (!has(3)) return NEED_MORE;
        const n = p(2);
        this.onRequest?.({ kind: 'GS r', n: n >= 48 ? n - 48 : n });
        const what = n === 1 || n === 49 ? 'paper sensor' : n === 2 || n === 50 ? 'drawer kick-out connector' : n === 4 || n === 52 ? 'ink' : `#${n}`;
        return this.cmd(buf, pos, 3, name, `Transmit status: ${what}`, 'status');
      }
      case 0x49: { // GS I n
        if (!has(3)) return NEED_MORE;
        this.onRequest?.({ kind: 'GS I', n: p(2) });
        return this.cmd(buf, pos, 3, name, `Transmit printer ID: ${p(2)}`, 'status');
      }
      case 0x61: { // GS a n
        if (!has(3)) return NEED_MORE;
        this.onRequest?.({ kind: 'GS a', n: p(2) });
        return this.cmd(buf, pos, 3, name, p(2) === 0 ? 'Automatic Status Back: disabled' : `Automatic Status Back: enabled (mask 0x${p(2).toString(16)})`, 'status');
      }
      case 0x50: // GS P x y
        if (!has(4)) return NEED_MORE;
        return this.cmd(buf, pos, 4, name, `Set motion units: x=${p(2)} y=${p(3)} (noted; simulator uses 1 dot)`);
      case 0x54: // GS T n
        if (!has(3)) return NEED_MORE;
        return this.cmd(buf, pos, 3, name, 'Set print position to beginning of print line');
      case 0x62: // GS b n
        if (!has(3)) return NEED_MORE;
        return this.cmd(buf, pos, 3, name, `Smoothing: ${p(2) & 1 ? 'on' : 'off'} (no visual effect)`);
      case 0x3a: // GS : macro
        return this.unsupported(buf, pos, 2, name, 'Macro definition is not supported; ignored');
      case 0x5e: // GS ^ r t m
        if (!has(5)) return NEED_MORE;
        return this.unsupported(buf, pos, 5, name, 'Macro execution is not supported; ignored');
      case 0x67: { // GS g 0 m nL nH / GS g 2 m nL nH
        if (!has(3)) return NEED_MORE;
        const len = p(2) === 0x30 || p(2) === 0x32 ? 6 : 3;
        if (!has(len)) return NEED_MORE;
        return this.unsupported(buf, pos, len, `GS g ${String.fromCharCode(p(2))}`, 'Maintenance counters are not simulated');
      }
      case 0x63: // GS c
        return this.unsupported(buf, pos, 2, name, 'Counter printing is not supported');
      case 0x43: { // GS C 0/1/2/; ...
        if (!has(3)) return NEED_MORE;
        const sub = p(2);
        const len = sub === 0x30 ? 5 : sub === 0x31 ? 8 : sub === 0x32 ? 4 : 3;
        if (!has(len)) return NEED_MORE;
        return this.unsupported(buf, pos, len, `GS C ${String.fromCharCode(sub)}`, 'Counter printing is not supported');
      }
      case 0x6a: // GS j n
        if (!has(3)) return NEED_MORE;
        return this.cmd(buf, pos, 3, name, `Automatic Status Back for ink: ${p(2)} (no ink on thermal printers)`, 'status');
      case 0x7a: // GS z 0 t1 t2
        if (!has(5)) return NEED_MORE;
        return this.unsupported(buf, pos, 5, name);
      default:
        return this.unsupported(buf, pos, 2, name, 'Unknown GS command; skipped 2 bytes');
    }
  }

  private barcodeCommand(buf: Uint8Array, pos: number): number {
    if (pos + 2 >= buf.length) return NEED_MORE;
    const m = buf[pos + 2]!;
    let data: Uint8Array;
    let len: number;
    let symbology: BarcodeSymbology | undefined;
    if (m <= 6) {
      symbology = BARCODE_A[m];
      let end = pos + 3;
      while (end < buf.length && buf[end] !== 0) end++;
      if (end >= buf.length) {
        if (buf.length - pos > 512) {
          // Printer gives up on runaway data; treat as a malformed command.
          return this.unsupported(buf, pos, 3, 'GS k', 'Barcode data without NUL terminator; header skipped');
        }
        return NEED_MORE;
      }
      data = buf.slice(pos + 3, end);
      len = end - pos + 1;
    } else if (m >= 65 && m <= 79) {
      if (pos + 3 >= buf.length) return NEED_MORE;
      const n = buf[pos + 3]!;
      len = 4 + n;
      if (pos + len > buf.length) return NEED_MORE;
      data = buf.slice(pos + 4, pos + len);
      symbology = BARCODE_B[m];
    } else {
      return this.unsupported(buf, pos, 3, 'GS k', `Barcode system ${m} unknown; header skipped`);
    }
    const text = Array.from(data, (b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : `\\x${b.toString(16).padStart(2, '0')}`)).join('');
    if (!symbology) return this.unsupported(buf, pos, len, 'GS k', `Barcode system ${m} (GS1 DataBar / other) not supported; data ${JSON.stringify(text)}`);

    this.flushTextRun();
    if (this.segments.length > 0 || this.bands.length > 0) this.printLine();
    let modules = '';
    let hri = text;
    let error: string | undefined;
    let note = '';
    try {
      const r = encodeBarcode(symbology, data);
      modules = r.modules;
      hri = r.hri;
      if (r.warning) note = ` (${r.warning})`;
    } catch (e) {
      error = (e as Error).message;
    }
    this.blocks.push({
      type: 'barcode', symbology, data: text, modules, moduleWidth: this.barcode.moduleWidth, height: this.barcode.height,
      hri, hriPosition: this.barcode.hriPosition, hriFont: this.barcode.hriFont, align: this.align,
      marginLeft: this.marginLeft, areaWidth: this.areaWidth, ...(error ? { error } : {}),
    });
    if (error) return this.cmd(buf, pos, len, 'GS k', `Barcode ${symbology} ${JSON.stringify(text)}: invalid data, not printed by a real printer (${error})`, 'unsupported');
    return this.cmd(buf, pos, len, 'GS k', `Print barcode ${symbology}: ${JSON.stringify(text)}${note}`);
  }

  private gsParen(buf: Uint8Array, pos: number): number {
    if (pos + 5 > buf.length) return NEED_MORE;
    const fnChar = buf[pos + 2]!;
    const size = buf[pos + 3]! + buf[pos + 4]! * 256;
    const len = 5 + size;
    if (pos + len > buf.length) return NEED_MORE;
    const name = `GS ( ${String.fromCharCode(fnChar)}`;
    if (fnChar === 0x6b) return this.symbol2d(buf, pos, len);
    if (fnChar === 0x4c) return this.graphics(buf, pos, pos + 5, size, 'GS ( L', len);
    if (fnChar === 0x41) return this.cmd(buf, pos, len, name, 'Execute test print (ignored)');
    if (fnChar === 0x48) return this.cmd(buf, pos, len, name, 'Request transmission of response (no response)', 'status');
    return this.unsupported(buf, pos, len, name, `${name} (${size} parameter bytes) is not supported; skipped`);
  }

  private symbol2d(buf: Uint8Array, pos: number, len: number): number {
    if (len < 7) return this.unsupported(buf, pos, len, 'GS ( k', 'Malformed 2D symbol command');
    const cn = buf[pos + 5]!;
    const fn = buf[pos + 6]!;
    const symbol = SYMBOL_2D[cn] ?? `symbol ${cn}`;
    const arg = len > 7 ? buf[pos + 7]! : 0;

    if (cn === 49) {
      switch (fn) {
        case 65:
          this.qr.model = arg;
          return this.cmd(buf, pos, len, 'GS ( k', `QR Code: select model ${arg === 49 ? '1' : arg === 51 ? 'Micro QR' : '2'}${arg !== 50 ? ' (rendered as model 2)' : ''}`);
        case 67:
          this.qr.moduleSize = Math.min(16, Math.max(1, arg));
          return this.cmd(buf, pos, len, 'GS ( k', `QR Code: module size ${this.qr.moduleSize} dots`);
        case 69: {
          const levels: QrEcLevel[] = ['L', 'M', 'Q', 'H'];
          this.qr.ecLevel = levels[arg - 48] ?? 'L';
          return this.cmd(buf, pos, len, 'GS ( k', `QR Code: error correction level ${this.qr.ecLevel}`);
        }
        case 80: {
          this.qr.data = buf.slice(pos + 8, pos + len);
          return this.cmd(buf, pos, len, 'GS ( k', `QR Code: store ${this.qr.data.length} bytes: ${JSON.stringify(decodePayload(this.qr.data, this.page).slice(0, 120))}`);
        }
        case 81: {
          this.flushTextRun();
          if (this.segments.length > 0 || this.bands.length > 0) this.printLine();
          const data = this.qr.data ?? new Uint8Array(0);
          const text = decodePayload(data, this.page);
          if (data.length === 0) return this.unsupported(buf, pos, len, 'GS ( k', 'QR Code: print requested with no stored data; nothing printed');
          try {
            const q = encodeQr(data, this.qr.ecLevel);
            this.blocks.push({
              type: 'qr', data: text, rows: q.rows, moduleSize: this.qr.moduleSize, ecLevel: this.qr.ecLevel, version: q.version,
              align: this.align, marginLeft: this.marginLeft, areaWidth: this.areaWidth,
            });
            return this.cmd(buf, pos, len, 'GS ( k', `QR Code: print (version ${q.version}, ${q.size}x${q.size} modules, EC ${this.qr.ecLevel})`);
          } catch (e) {
            this.blocks.push({
              type: 'qr', data: text, rows: [], moduleSize: this.qr.moduleSize, ecLevel: this.qr.ecLevel, version: 0,
              align: this.align, marginLeft: this.marginLeft, areaWidth: this.areaWidth, error: (e as Error).message,
            });
            return this.cmd(buf, pos, len, 'GS ( k', `QR Code: cannot print (${(e as Error).message})`, 'unsupported');
          }
        }
        case 82:
          return this.cmd(buf, pos, len, 'GS ( k', 'QR Code: transmit size information (no response)', 'status');
        default:
          return this.unsupported(buf, pos, len, 'GS ( k', `QR Code function ${fn} is not supported`);
      }
    }

    // Other 2D symbologies: remember stored data and draw a labelled placeholder on print.
    if (fn === 80) {
      this.symbolData.set(cn, buf.slice(pos + 8, pos + len));
      return this.cmd(buf, pos, len, 'GS ( k', `${symbol}: store ${len - 8} bytes`);
    }
    if (fn === 81) {
      this.flushTextRun();
      if (this.segments.length > 0) this.printLine();
      const data = this.symbolData.get(cn) ?? new Uint8Array(0);
      this.blocks.push({ type: 'placeholder', label: symbol, detail: decodePayload(data, this.page), align: this.align });
      return this.cmd(buf, pos, len, 'GS ( k', `${symbol}: print (drawn as a placeholder; symbology not rendered)`, 'unsupported');
    }
    return this.cmd(buf, pos, len, 'GS ( k', `${symbol}: setting function ${fn} (noted)`);
  }

  /** GS ( L / GS 8 L graphics. Only raster store (fn 112) and print (fn 50) are implemented. */
  private graphics(buf: Uint8Array, pos: number, body: number, size: number, name: 'GS ( L' | 'GS 8 L', len: number): number {
    if (size < 2) return this.unsupported(buf, pos, len, name, 'Malformed graphics command');
    const fn = buf[body + 1]!;
    if (fn === 112 && size >= 10) {
      const tone = buf[body + 2]!;
      const bx = buf[body + 3]!;
      const by = buf[body + 4]!;
      const width = buf[body + 6]! + buf[body + 7]! * 256;
      const height = buf[body + 8]! + buf[body + 9]! * 256;
      const rowBytes = Math.ceil(width / 8);
      const planeSize = rowBytes * height;
      if (tone !== 48 || size < 10 + planeSize) {
        return this.unsupported(buf, pos, len, name, 'Only monochrome raster graphics are supported');
      }
      this.storedGraphic = { width, height, scaleX: bx === 2 ? 2 : 1, scaleY: by === 2 ? 2 : 1, bits: buf.slice(body + 10, body + 10 + planeSize) };
      return this.cmd(buf, pos, len, name, `Store raster graphics in print buffer: ${width}x${height} dots`);
    }
    if (fn === 50 || fn === 2) {
      if (!this.storedGraphic) return this.unsupported(buf, pos, len, name, 'Print buffered graphics: nothing stored');
      this.flushTextRun();
      if (this.segments.length > 0) this.printLine();
      this.pushImage(this.storedGraphic, name);
      this.storedGraphic = null;
      return this.cmd(buf, pos, len, name, 'Print graphics data in print buffer');
    }
    return this.unsupported(buf, pos, len, name, `Graphics function ${fn} is not supported (NV/download graphics are not simulated)`);
  }

  // ---------------------------------------------------------------- FS

  private fs(buf: Uint8Array, pos: number): number {
    if (pos + 1 >= buf.length) return NEED_MORE;
    const c = buf[pos + 1]!;
    const has = (n: number): boolean => pos + n <= buf.length;
    const name = c >= 0x20 && c < 0x7f ? `FS ${String.fromCharCode(c)}` : `FS 0x${c.toString(16).padStart(2, '0')}`;
    switch (c) {
      case 0x70: // FS p n m
        if (!has(4)) return NEED_MORE;
        this.flushTextRun();
        if (this.segments.length > 0) this.printLine();
        this.blocks.push({ type: 'placeholder', label: 'NV bit image', detail: `Logo #${buf[pos + 2]} stored in printer memory (not available to the simulator)`, align: this.align });
        return this.unsupported(buf, pos, 4, name, `Print NV bit image #${buf[pos + 2]} (not stored in the simulator; placeholder drawn)`);
      case 0x71: { // FS q n [xL xH yL yH d1...dk]1...n
        if (!has(3)) return NEED_MORE;
        const count = buf[pos + 2]!;
        let q = pos + 3;
        for (let i = 0; i < count; i++) {
          if (q + 4 > buf.length) return NEED_MORE;
          const xb = buf[q]! + buf[q + 1]! * 256;
          const yb = buf[q + 2]! + buf[q + 3]! * 256;
          q += 4 + xb * yb * 8;
        }
        if (q > buf.length) return NEED_MORE;
        return this.unsupported(buf, pos, q - pos, name, 'Define NV bit image is not simulated; data skipped');
      }
      case 0x21: // FS ! n
      case 0x2d: // FS - n
      case 0x57: // FS W n
      case 0x43: // FS C n
        if (!has(3)) return NEED_MORE;
        return this.cmd(buf, pos, 3, name, 'Kanji/multibyte setting (noted; not applied)');
      case 0x26: // FS &
      case 0x2e: // FS .
        return this.cmd(buf, pos, 2, name, c === 0x26 ? 'Kanji mode on (not applied)' : 'Kanji mode off');
      case 0x53: // FS S n1 n2
        if (!has(4)) return NEED_MORE;
        return this.cmd(buf, pos, 4, name, 'Kanji spacing (noted)');
      case 0x28: { // FS ( X pL pH ...
        if (!has(5)) return NEED_MORE;
        const len = 5 + buf[pos + 3]! + buf[pos + 4]! * 256;
        if (!has(len)) return NEED_MORE;
        return this.unsupported(buf, pos, len, `FS ( ${String.fromCharCode(buf[pos + 2]!)}`);
      }
      default:
        return this.unsupported(buf, pos, 2, name, 'Unknown FS command; skipped 2 bytes');
    }
  }

  // ---------------------------------------------------------------- DLE (real-time)

  private dle(buf: Uint8Array, pos: number): number {
    if (pos + 1 >= buf.length) return NEED_MORE;
    const c = buf[pos + 1]!;
    const has = (n: number): boolean => pos + n <= buf.length;
    switch (c) {
      case 0x04: { // DLE EOT n [a]
        if (!has(3)) return NEED_MORE;
        const n = buf[pos + 2]!;
        if (n === 7 || n === 8) {
          if (!has(4)) return NEED_MORE;
          this.onRequest?.({ kind: 'DLE EOT', n, a: buf[pos + 3]! });
          return this.cmd(buf, pos, 4, 'DLE EOT', `Real-time status request n=${n} a=${buf[pos + 3]}`, 'status');
        }
        this.onRequest?.({ kind: 'DLE EOT', n });
        const what: Record<number, string> = { 1: 'printer status', 2: 'offline cause', 3: 'error cause', 4: 'roll paper sensor', 5: 'print status' };
        return this.cmd(buf, pos, 3, 'DLE EOT', `Real-time status request: ${what[n] ?? `n=${n}`}`, 'status');
      }
      case 0x05: { // DLE ENQ n
        if (!has(3)) return NEED_MORE;
        this.onRequest?.({ kind: 'DLE ENQ', n: buf[pos + 2]! });
        const what: Record<number, string> = { 0: 'recover (legacy)', 1: 'recover and restart', 2: 'recover and clear buffers' };
        return this.cmd(buf, pos, 3, 'DLE ENQ', `Real-time request: ${what[buf[pos + 2]!] ?? buf[pos + 2]}`, 'status');
      }
      case 0x14: { // DLE DC4 fn ...
        if (!has(3)) return NEED_MORE;
        const fn = buf[pos + 2]!;
        if (fn === 1) {
          if (!has(5)) return NEED_MORE;
          const m = buf[pos + 3]!;
          const t = buf[pos + 4]!;
          const pin: 2 | 5 = m === 1 ? 5 : 2;
          this.blocks.push({ type: 'drawer', pin, onMs: t * 100, offMs: t * 100 });
          this.onRequest?.({ kind: 'drawer', pin });
          return this.cmd(buf, pos, 5, 'DLE DC4', `Real-time pulse (cash drawer) on pin ${pin}: ${t * 100} ms`);
        }
        if (fn === 2 || fn === 8) {
          if (!has(8)) return NEED_MORE;
          return this.cmd(buf, pos, 8, 'DLE DC4', fn === 2 ? 'Execute power-off sequence (ignored)' : 'Clear buffers (ignored)');
        }
        if (fn === 7) {
          if (!has(4)) return NEED_MORE;
          return this.cmd(buf, pos, 4, 'DLE DC4', 'Transmit specified status (no response)', 'status');
        }
        return this.unsupported(buf, pos, 3, 'DLE DC4', `Real-time function ${fn} is not supported`);
      }
      default:
        return this.unsupported(buf, pos, 2, `DLE 0x${c.toString(16).padStart(2, '0')}`, 'Unknown DLE command; skipped 2 bytes');
    }
  }
}

/** Decodes a complete job in one go (no real-time responses). */
export function decodeEscPos(bytes: Uint8Array, options: DecoderOptions): RenderedDocument {
  const d = new EscPosDecoder(options);
  d.feed(bytes);
  return d.finish();
}

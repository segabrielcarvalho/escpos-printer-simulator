import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { decodeEscPos, EscPosDecoder, type HostRequest } from '../src/escpos/decoder.ts';
import type { Block, LineBlock, RenderedDocument } from '../src/escpos/model.ts';

const ESC = 0x1b;
const GS = 0x1d;
const DLE = 0x10;
const LF = 0x0a;

const OPTS = { paperWidthMm: 80, dotsWidth: 576, columns: 48, codePage: 'cp437' };

function bytes(...parts: (number | string | number[] | Uint8Array)[]): Uint8Array {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === 'number') out.push(p);
    else if (typeof p === 'string') out.push(...Buffer.from(p, 'latin1'));
    else out.push(...p);
  }
  return Uint8Array.from(out);
}

function decode(...parts: Parameters<typeof bytes>): RenderedDocument {
  return decodeEscPos(bytes(...parts), OPTS);
}

function lines(doc: RenderedDocument): LineBlock[] {
  return doc.blocks.filter((b): b is LineBlock => b.type === 'line');
}

function only<T extends Block['type']>(doc: RenderedDocument, type: T): Extract<Block, { type: T }> {
  const found = doc.blocks.filter((b) => b.type === type);
  assert.equal(found.length, 1, `expected exactly one ${type} block, got ${found.length}`);
  return found[0] as Extract<Block, { type: T }>;
}

function names(doc: RenderedDocument): string[] {
  return doc.commands.map((c) => c.name);
}

describe('text and line feeds', () => {
  test('plain text and LF produce lines', () => {
    const doc = decode('Hello', LF, 'World', LF);
    assert.deepEqual(lines(doc).map((l) => l.segments.map((s) => s.text).join('')), ['Hello', 'World']);
    assert.equal(doc.text, 'Hello\nWorld\n');
  });

  test('text without a final LF is flushed at the end of the job', () => {
    assert.equal(decode('tail').text, 'tail\n');
  });

  test('empty LF feeds one line of paper', () => {
    const doc = decode('a', LF, LF, 'b', LF);
    assert.equal(doc.blocks[1]!.type, 'feed');
    assert.equal((doc.blocks[1] as { dots: number }).dots, 30);
  });

  test('long lines wrap at the printable width (48 columns of font A)', () => {
    const doc = decode('x'.repeat(50), LF);
    const ls = lines(doc);
    assert.equal(ls.length, 2);
    assert.equal(ls[0]!.segments[0]!.text.length, 48);
    assert.equal(ls[1]!.segments[0]!.text.length, 2);
  });

  test('CR is ignored', () => {
    assert.equal(decode('a', 0x0d, LF).text, 'a\n');
  });

  test('HT moves to the next 8-column tab stop', () => {
    const doc = decode('ab', 0x09, 'c', LF);
    const segs = lines(doc)[0]!.segments;
    assert.equal(segs[1]!.x, 8 * 12);
    assert.equal(doc.text, 'ab      c\n');
  });

  test('ESC D sets custom tab stops', () => {
    const doc = decode(ESC, 0x44, 4, 10, 0, 'a', 0x09, 'b', 0x09, 'c', LF);
    assert.equal(doc.text, 'a   b     c\n');
  });

  test('ESC $ sets an absolute position', () => {
    const doc = decode('a', ESC, 0x24, 120, 0, 'b', LF);
    assert.equal(lines(doc)[0]!.segments[1]!.x, 120);
  });
});

describe('initialisation', () => {
  test('ESC @ resets styles and discards the unprinted buffer', () => {
    const doc = decode(ESC, 0x45, 1, 'lost', ESC, 0x40, 'kept', LF);
    const seg = lines(doc)[0]!.segments[0]!;
    assert.equal(seg.text, 'kept');
    assert.equal(seg.style.bold, false);
    assert.match(doc.commands.find((c) => c.name === 'ESC @')!.description, /discarded/);
  });
});

describe('character styles', () => {
  test('ESC a: justification left/center/right (both 0-2 and ASCII 48-50 forms)', () => {
    const doc = decode(ESC, 0x61, 1, 'c', LF, ESC, 0x61, 0x32, 'r', LF, ESC, 0x61, 0, 'l', LF);
    assert.deepEqual(lines(doc).map((l) => l.align), ['center', 'right', 'left']);
    assert.equal(doc.text.split('\n')[0], ' '.repeat(23) + 'c');
  });

  test('ESC E: emphasized on/off', () => {
    const doc = decode(ESC, 0x45, 1, 'B', ESC, 0x45, 0, 'n', LF);
    const segs = lines(doc)[0]!.segments;
    assert.equal(segs[0]!.style.bold, true);
    assert.equal(segs[1]!.style.bold, false);
  });

  test('ESC G: double-strike renders as bold', () => {
    const seg = lines(decode(ESC, 0x47, 1, 'x', LF))[0]!.segments[0]!;
    assert.equal(seg.style.bold, true);
  });

  test('ESC -: underline 1 and 2 dots', () => {
    const doc = decode(ESC, 0x2d, 1, 'a', ESC, 0x2d, 2, 'b', ESC, 0x2d, 0x30, 'c', LF);
    assert.deepEqual(lines(doc)[0]!.segments.map((s) => s.style.underline), [1, 2, 0]);
  });

  test('GS !: width and height multipliers', () => {
    const seg = lines(decode(GS, 0x21, 0x21, 'W', LF))[0]!.segments[0]!;
    assert.equal(seg.style.width, 3);
    assert.equal(seg.style.height, 2);
    assert.equal(seg.cellWidth, 36);
    assert.equal(seg.cellHeight, 48);
  });

  test('double-size text wraps at half the columns', () => {
    const doc = decode(GS, 0x21, 0x11, 'y'.repeat(30), LF);
    assert.equal(lines(doc)[0]!.segments[0]!.text.length, 24);
  });

  test('ESC !: print mode bits (font B, bold, double height/width, underline)', () => {
    const s = lines(decode(ESC, 0x21, 0x01 | 0x08 | 0x10 | 0x20 | 0x80, 'x', LF))[0]!.segments[0]!.style;
    assert.deepEqual([s.font, s.bold, s.height, s.width, s.underline], ['B', true, 2, 2, 1]);
  });

  test('ESC M: font A / font B', () => {
    const doc = decode(ESC, 0x4d, 1, 'b', ESC, 0x4d, 0x30, 'a', LF);
    const segs = lines(doc)[0]!.segments;
    assert.equal(segs[0]!.style.font, 'B');
    assert.equal(segs[0]!.cellWidth, 9);
    assert.equal(segs[1]!.style.font, 'A');
  });

  test('font B allows 64 columns on 80 mm paper', () => {
    const doc = decode(ESC, 0x4d, 1, 'z'.repeat(64), LF);
    assert.equal(lines(doc).length, 1);
  });

  test('GS B: white/black reverse', () => {
    const doc = decode(GS, 0x42, 1, 'inv', GS, 0x42, 0, LF);
    assert.equal(lines(doc)[0]!.segments[0]!.style.invert, true);
  });

  test('ESC { upside-down and ESC r red colour', () => {
    const s = lines(decode(ESC, 0x7b, 1, ESC, 0x72, 1, 'x', LF))[0]!.segments[0]!.style;
    assert.equal(s.upsideDown, true);
    assert.equal(s.red, true);
  });

  test('ESC SP: right-side character spacing widens cells', () => {
    const seg = lines(decode(ESC, 0x20, 4, 'ab', LF))[0]!.segments[0]!;
    assert.equal(seg.cellWidth, 16);
  });

  test('ESC 3 / ESC 2: line spacing', () => {
    const doc = decode(ESC, 0x33, 50, 'a', LF, ESC, 0x32, 'b', LF);
    assert.deepEqual(lines(doc).map((l) => l.advance), [50, 30]);
  });

  test('GS L / GS W: left margin and print area width', () => {
    const l = lines(decode(GS, 0x4c, 48, 0, GS, 0x57, 0x80, 0x01, 'm', LF))[0]!;
    assert.equal(l.marginLeft, 48);
    assert.equal(l.areaWidth, 384);
  });
});

describe('code pages (ESC t)', () => {
  test('CP437 is the default (power-on) table', () => {
    // 0x87 = ç, 0x82 = é, 0x81 = ü in CP437
    assert.equal(decode(0x87, 0x82, 0x81, LF).text, 'çéü\n');
  });

  test('ESC t 2 selects CP850: Portuguese accents', () => {
    // "Ação São Pão Você" in CP850
    const txt = decode(ESC, 0x74, 2, 'A', 0x87, 0xc6, 'o S', 0xc6, 'o P', 0xc6, 'o Voc', 0x88, LF).text;
    assert.equal(txt, 'Ação São Pão Você\n');
  });

  test('CP850 capitals: Ã Õ Á Í Ó Ú Ê Ô À Ç', () => {
    const txt = decode(ESC, 0x74, 2, 0xc7, 0xe5, 0xb5, 0xd6, 0xe0, 0xe9, 0xd2, 0xe2, 0xb7, 0x80, LF).text;
    assert.equal(txt, 'ÃÕÁÍÓÚÊÔÀÇ\n');
  });

  test('ESC t 3 selects CP860 (PC860 Portuguese)', () => {
    // CP860: 0x84 ã, 0x94 õ, 0x8e Ã, 0x99 Õ, 0x87 ç, 0x80 Ç, 0x89 Ê, 0x8c Ô, 0x91 À, 0x86 Á
    const txt = decode(ESC, 0x74, 3, 0x84, 0x94, 0x8e, 0x99, 0x87, 0x80, 0x89, 0x8c, 0x91, 0x86, LF).text;
    assert.equal(txt, 'ãõÃÕçÇÊÔÀÁ\n');
  });

  test('CP860 sentence', () => {
    // "Promoção: pão de açúcar" in CP860
    const txt = decode(ESC, 0x74, 0x03, 'Promo', 0x87, 0x84, 'o: p', 0x84, 'o de a', 0x87, 0xa3, 'car', LF).text;
    assert.equal(txt, 'Promoção: pão de açúcar\n');
  });

  test('ESC t 16 selects WPC1252 and ESC t 19 selects PC858 (euro)', () => {
    assert.equal(decode(ESC, 0x74, 16, 0xe7, 0xe3, 0x80, LF).text, 'çã€\n');
    assert.equal(decode(ESC, 0x74, 19, 0xd5, LF).text, '€\n');
  });

  test('an unknown table keeps the current one and is logged as unsupported', () => {
    const doc = decode(ESC, 0x74, 99, 0x87, LF);
    assert.equal(doc.text, 'ç\n');
    assert.equal(doc.stats.unsupported, 1);
  });

  test('the printer default code page is configurable', () => {
    const doc = decodeEscPos(bytes(0x84, LF), { ...OPTS, codePage: 'cp860' });
    assert.equal(doc.text, 'ã\n');
  });
});

describe('paper feed and cutting', () => {
  test('ESC d n: print and feed n lines', () => {
    const doc = decode('a', ESC, 0x64, 3);
    assert.equal(doc.blocks[0]!.type, 'line');
    assert.deepEqual(doc.blocks[1], { type: 'feed', dots: 60 });
  });

  test('ESC J n: print and feed n dots', () => {
    const doc = decode(ESC, 0x4a, 100);
    assert.deepEqual(doc.blocks, [{ type: 'feed', dots: 100 }]);
  });

  test('GS V 0 / GS V 1: full and partial cut', () => {
    const doc = decode(GS, 0x56, 0, GS, 0x56, 0x31);
    assert.deepEqual(doc.blocks, [
      { type: 'cut', partial: false, feedDots: 0 },
      { type: 'cut', partial: true, feedDots: 0 },
    ]);
  });

  test('GS V 65/66 n: feed and cut', () => {
    const doc = decode(GS, 0x56, 65, 20, GS, 0x56, 66, 5);
    assert.deepEqual(doc.blocks, [
      { type: 'cut', partial: false, feedDots: 20 },
      { type: 'cut', partial: true, feedDots: 5 },
    ]);
  });

  test('a cut prints the pending line first', () => {
    const doc = decode('pending', GS, 0x56, 0);
    assert.deepEqual(doc.blocks.map((b) => b.type), ['line', 'cut']);
    assert.equal(doc.text, 'pending\n[CUT]\n');
  });

  test('legacy ESC i / ESC m cuts', () => {
    const doc = decode(ESC, 0x69, ESC, 0x6d);
    assert.deepEqual(doc.blocks.map((b) => (b.type === 'cut' ? b.partial : null)), [false, true]);
  });
});

describe('cash drawer and buzzer', () => {
  test('ESC p m t1 t2: drawer pulse on pin 2 / pin 5', () => {
    const doc = decode(ESC, 0x70, 0, 25, 250, ESC, 0x70, 0x31, 50, 50);
    assert.deepEqual(doc.blocks, [
      { type: 'drawer', pin: 2, onMs: 50, offMs: 500 },
      { type: 'drawer', pin: 5, onMs: 100, offMs: 100 },
    ]);
    assert.equal(doc.stats.drawerKicks, 2);
  });

  test('DLE DC4 1 m t: real-time drawer pulse', () => {
    const d = only(decode(DLE, 0x14, 1, 0, 3), 'drawer');
    assert.equal(d.pin, 2);
    assert.equal(d.onMs, 300);
  });

  test('ESC ( A: beeper', () => {
    const b = only(decode(ESC, 0x28, 0x41, 4, 0, 0x30, 0x30, 3, 10), 'beep');
    assert.equal(b.times, 3);
  });

  test('ESC B n t: buzzer', () => {
    assert.deepEqual(only(decode(ESC, 0x42, 2, 3), 'beep'), { type: 'beep', times: 2, durationMs: 150 });
  });
});

describe('barcodes (GS k)', () => {
  test('GS k format B (m=67 EAN13) with GS h / GS w / GS H / GS f parameters', () => {
    const doc = decode(GS, 0x68, 80, GS, 0x77, 2, GS, 0x48, 2, GS, 0x66, 1, GS, 0x6b, 67, 12, '400638133393');
    const b = only(doc, 'barcode');
    assert.equal(b.symbology, 'EAN13');
    assert.equal(b.height, 80);
    assert.equal(b.moduleWidth, 2);
    assert.equal(b.hriPosition, 'below');
    assert.equal(b.hriFont, 'B');
    assert.equal(b.hri, '4006381333931');
    assert.equal(b.modules.length, 95);
    assert.equal(b.error, undefined);
  });

  test('GS k format A (NUL terminated, m=4 CODE39)', () => {
    const b = only(decode(GS, 0x6b, 4, 'ABC-123', 0), 'barcode');
    assert.equal(b.symbology, 'CODE39');
    assert.equal(b.data, 'ABC-123');
    assert.ok(b.modules.length > 0);
  });

  test('GS k CODE128 with code set selector', () => {
    const b = only(decode(GS, 0x6b, 73, 10, '{BPEDIDO42'), 'barcode');
    assert.equal(b.symbology, 'CODE128');
    assert.equal(b.hri, 'PEDIDO42');
  });

  test('UPC-A, EAN8, ITF, CODABAR are encoded', () => {
    const doc = decode(
      GS, 0x6b, 65, 11, '03600029145',
      GS, 0x6b, 68, 7, '9638507',
      GS, 0x6b, 70, 4, '1234',
      GS, 0x6b, 71, 6, 'A1234B',
    );
    const bs = doc.blocks.filter((b) => b.type === 'barcode');
    assert.deepEqual(bs.map((b) => (b.type === 'barcode' ? [b.symbology, Boolean(b.error)] : null)), [
      ['UPC-A', false], ['EAN8', false], ['ITF', false], ['CODABAR', false],
    ]);
  });

  test('invalid barcode data is flagged but does not stop the job', () => {
    const doc = decode(GS, 0x6b, 67, 3, 'abc', 'after', LF);
    const b = only(doc, 'barcode');
    assert.ok(b.error);
    assert.equal(lines(doc)[0]!.segments[0]!.text, 'after');
  });
});

describe('QR code (GS ( k)', () => {
  const store = (data: string): number[] => {
    const d = [...Buffer.from(data, 'utf8')];
    const n = d.length + 3;
    return [GS, 0x28, 0x6b, n & 0xff, n >> 8, 0x31, 0x50, 0x30, ...d];
  };

  test('model, module size, EC level, store and print', () => {
    const doc = decode(
      GS, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0,
      GS, 0x28, 0x6b, 3, 0, 0x31, 0x43, 6,
      GS, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x33,
      store('https://example.com/ação'),
      GS, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30,
    );
    const q = only(doc, 'qr');
    assert.equal(q.data, 'https://example.com/ação');
    assert.equal(q.moduleSize, 6);
    assert.equal(q.ecLevel, 'H');
    assert.equal(q.rows.length, 17 + 4 * q.version);
    assert.equal(q.rows[0]!.slice(0, 7), '1111111'); // finder pattern
  });

  test('print without stored data is reported, not fatal', () => {
    const doc = decode(GS, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30, 'ok', LF);
    assert.equal(doc.stats.unsupported, 1);
    assert.equal(doc.text, 'ok\n');
  });

  test('PDF417 is recognised and drawn as a placeholder', () => {
    const d = [...Buffer.from('PDF DATA')];
    const n = d.length + 3;
    const doc = decode(GS, 0x28, 0x6b, n, 0, 0x30, 0x50, 0x30, d, GS, 0x28, 0x6b, 3, 0, 0x30, 0x51, 0x30);
    const p = only(doc, 'placeholder');
    assert.equal(p.label, 'PDF417');
    assert.equal(p.detail, 'PDF DATA');
  });
});

describe('images', () => {
  test('GS v 0: raster bit image', () => {
    // 16x2 dots: row 0 = 0xF0 0x0F, row 1 = 0xFF 0x00
    const doc = decode(GS, 0x76, 0x30, 0, 2, 0, 2, 0, 0xf0, 0x0f, 0xff, 0x00);
    const img = only(doc, 'image');
    assert.equal(img.width, 16);
    assert.equal(img.height, 2);
    assert.equal(img.scaleX, 1);
    assert.deepEqual([...Buffer.from(img.bitmap, 'base64')], [0xf0, 0x0f, 0xff, 0x00]);
  });

  test('GS v 0 with m=3 is quadruple size', () => {
    const img = only(decode(GS, 0x76, 0x30, 3, 1, 0, 1, 0, 0xaa), 'image');
    assert.deepEqual([img.scaleX, img.scaleY], [2, 2]);
  });

  test('ESC * 33: 24-dot double-density column image', () => {
    // 2 columns; column 0 top byte 0x80 (top-left dot), column 1 bottom byte 0x01 (bottom-right dot)
    const doc = decode(ESC, 0x33, 24, ESC, 0x2a, 33, 2, 0, 0x80, 0, 0, 0, 0, 0x01, LF);
    const img = only(doc, 'image');
    assert.equal(img.source, 'ESC *');
    assert.deepEqual([img.width, img.height, img.scaleX, img.scaleY], [2, 24, 1, 1]);
    const bits = Buffer.from(img.bitmap, 'base64');
    assert.equal(bits[0], 0x80); // row 0: column 0 set
    assert.equal(bits[23], 0x40); // row 23: column 1 set
  });

  test('ESC * 0: 8-dot single density is stretched', () => {
    const img = only(decode(ESC, 0x2a, 0, 1, 0, 0xff, LF), 'image');
    assert.deepEqual([img.width, img.height, img.scaleX, img.scaleY], [1, 8, 2, 3]);
  });

  test('GS * / GS /: define and print a downloaded bit image', () => {
    // x=1 (8 columns), y=1 (8 rows): column 0 = 0x80 (top-left dot), others empty
    const doc = decode(GS, 0x2a, 1, 1, 0x80, 0, 0, 0, 0, 0, 0, 0x01, GS, 0x2f, 0);
    const img = only(doc, 'image');
    assert.deepEqual([img.width, img.height], [8, 8]);
    const bits = Buffer.from(img.bitmap, 'base64');
    assert.equal(bits[0], 0x80); // (0,0)
    assert.equal(bits[7], 0x01); // column 7, bottom row
  });

  test('FS p: NV bit image is drawn as a placeholder', () => {
    const p = only(decode(0x1c, 0x70, 1, 0), 'placeholder');
    assert.equal(p.label, 'NV bit image');
  });

  test('GS ( L raster graphics: store (fn 112) and print (fn 50)', () => {
    const data = [0xff, 0x00];
    const size = 10 + data.length;
    const doc = decode(
      GS, 0x28, 0x4c, size & 0xff, size >> 8, 0x30, 112, 0x30, 1, 1, 0x31, 8, 0, 2, 0, data,
      GS, 0x28, 0x4c, 2, 0, 0x30, 50,
    );
    const img = only(doc, 'image');
    assert.deepEqual([img.width, img.height, img.source], [8, 2, 'GS ( L']);
  });
});

describe('status requests and real-time commands', () => {
  test('DLE EOT n, GS r n, GS I n and GS a n are reported to the handler in order', () => {
    const seen: HostRequest[] = [];
    const d = new EscPosDecoder(OPTS, (r) => seen.push(r));
    d.feed(bytes(DLE, 0x04, 1, DLE, 0x04, 4, GS, 0x72, 0x31, GS, 0x49, 67, GS, 0x61, 0xff));
    assert.deepEqual(seen, [
      { kind: 'DLE EOT', n: 1 },
      { kind: 'DLE EOT', n: 4 },
      { kind: 'GS r', n: 1 },
      { kind: 'GS I', n: 67 },
      { kind: 'GS a', n: 0xff },
    ]);
    const doc = d.finish();
    assert.equal(doc.stats.statusRequests, 5);
    assert.equal(doc.blocks.length, 0);
  });

  test('status requests are answered as soon as their bytes arrive (split across chunks)', () => {
    const seen: HostRequest[] = [];
    const d = new EscPosDecoder(OPTS, (r) => seen.push(r));
    d.feed(bytes('abc', DLE));
    assert.equal(seen.length, 0);
    d.feed(bytes(0x04));
    assert.equal(seen.length, 0);
    d.feed(bytes(2));
    assert.deepEqual(seen, [{ kind: 'DLE EOT', n: 2 }]);
  });

  test('bytes that look like DLE EOT inside raster data are not status requests', () => {
    const seen: HostRequest[] = [];
    const d = new EscPosDecoder(OPTS, (r) => seen.push(r));
    d.feed(bytes(GS, 0x76, 0x30, 0, 3, 0, 1, 0, DLE, 0x04, 1));
    d.finish();
    assert.equal(seen.length, 0);
  });

  test('ESC p and DLE DC4 notify the handler of a drawer pulse', () => {
    const seen: HostRequest[] = [];
    const d = new EscPosDecoder(OPTS, (r) => seen.push(r));
    d.feed(bytes(ESC, 0x70, 1, 10, 10, DLE, 0x14, 1, 0, 1));
    assert.deepEqual(seen, [{ kind: 'drawer', pin: 5 }, { kind: 'drawer', pin: 2 }]);
  });
});

describe('robustness', () => {
  test('an unknown ESC command is logged with its bytes and decoding continues', () => {
    const doc = decode('a', ESC, 0x01, 'b', LF);
    const unk = doc.commands.find((c) => c.kind === 'unsupported')!;
    assert.equal(unk.hex, '1b 01');
    assert.equal(unk.offset, 1);
    assert.equal(doc.text, 'ab\n');
  });

  test('unknown GS, FS and control bytes do not abort the job', () => {
    const doc = decode(GS, 0xfe, 'x', 0x1c, 0xfe, 'y', 0x05, 'z', LF);
    assert.equal(doc.text, 'xyz\n');
    assert.equal(doc.stats.unsupported, 3);
  });

  test('a command truncated by the end of the job is reported as incomplete', () => {
    const doc = decode('ok', LF, GS, 0x76, 0x30, 0, 10, 0, 10, 0, 1, 2, 3);
    assert.equal(doc.text, 'ok\n');
    const last = doc.commands[doc.commands.length - 1]!;
    assert.equal(last.kind, 'incomplete');
  });

  test('page-mode commands are skipped with the right parameter length', () => {
    const doc = decode(ESC, 0x57, 0, 0, 0, 0, 0, 2, 0, 2, 'after', LF);
    assert.equal(doc.text, 'after\n');
  });

  test('user-defined characters (ESC &) are skipped completely', () => {
    // y=3, c1=c2=0x41, x=2 -> 6 data bytes
    const doc = decode(ESC, 0x26, 3, 0x41, 0x41, 2, 1, 2, 3, 4, 5, 6, 'after', LF);
    assert.equal(doc.text, 'after\n');
  });

  test('byte-by-byte feeding gives the same result as one chunk', () => {
    const job = bytes(ESC, 0x40, ESC, 0x61, 1, GS, 0x21, 0x11, 'Título', LF, GS, 0x6b, 67, 12, '789123456789', GS, 0x56, 66, 3);
    const whole = decodeEscPos(job, OPTS);
    const d = new EscPosDecoder(OPTS);
    for (const b of job) d.feed(Uint8Array.of(b));
    const split = d.finish();
    assert.deepEqual(split.blocks, whole.blocks);
    assert.equal(split.text, whole.text);
  });

  test('every command is logged with offset and mnemonic', () => {
    const doc = decode(ESC, 0x40, ESC, 0x61, 1, 'Hi', LF, GS, 0x56, 0);
    assert.deepEqual(names(doc), ['ESC @', 'ESC a', 'TEXT', 'LF', 'GS V']);
    assert.deepEqual(doc.commands.map((c) => c.offset), [0, 2, 5, 7, 8]);
  });
});

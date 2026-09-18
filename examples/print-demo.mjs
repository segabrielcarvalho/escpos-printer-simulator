#!/usr/bin/env node
// Prints a demonstration receipt (accents, sizes, barcode, QR code, raster logo,
// cut and cash drawer) to a network ESC/POS printer - real or simulated.
//
//   node examples/print-demo.mjs [host] [port] [columns]
//   node examples/print-demo.mjs localhost 9100 48
//   node examples/print-demo.mjs --stdout > receipt.bin      # just write the bytes
//
// No dependencies. Text is encoded as code page 860 (Portuguese), selected with ESC t 3.
import net from 'node:net';

const args = process.argv.slice(2);
const toStdout = args.includes('--stdout');
const [host = 'localhost', port = '9100', cols = '48'] = args.filter((a) => !a.startsWith('--'));
const COLUMNS = Number(cols);

// ---- tiny ESC/POS builder --------------------------------------------------
const ESC = 0x1b, GS = 0x1d, LF = 0x0a;
const out = [];
const raw = (...bytes) => out.push(...bytes.flat());

// CP860 (PC860 Portuguese) upper half, 0x80..0xFF.
const CP860 =
  'ÇüéâãàÁçêÊèÍÔìÃÂÉÀÈôõòÚùÌÕÜ¢£Ù₧ÓáíóúñÑªº¿Ò¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
const encode = (s) => [...s].map((ch) => (ch.charCodeAt(0) < 0x80 ? ch.charCodeAt(0) : CP860.indexOf(ch) >= 0 ? 0x80 + CP860.indexOf(ch) : 0x3f));
const text = (s) => raw(encode(s));
const line = (s = '') => raw(encode(s), LF);
const align = (n) => raw(ESC, 0x61, n); // 0 left, 1 center, 2 right
const bold = (on) => raw(ESC, 0x45, on ? 1 : 0);
const underline = (n) => raw(ESC, 0x2d, n);
const size = (w, h) => raw(GS, 0x21, ((w - 1) << 4) | (h - 1));
const invert = (on) => raw(GS, 0x42, on ? 1 : 0);
const font = (f) => raw(ESC, 0x4d, f === 'B' ? 1 : 0);
const cols2 = (left, right, width = COLUMNS) => line(left + ' '.repeat(Math.max(1, width - left.length - right.length)) + right);
const rule = (ch = '-') => line(ch.repeat(COLUMNS));

function qr(data, moduleSize = 5) {
  const bytes = [...Buffer.from(data, 'utf8')];
  const n = bytes.length + 3;
  raw(GS, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0x00); // model 2
  raw(GS, 0x28, 0x6b, 3, 0, 0x31, 0x43, moduleSize); // module size
  raw(GS, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x31); // error correction M
  raw(GS, 0x28, 0x6b, n & 0xff, n >> 8, 0x31, 0x50, 0x30, bytes); // store
  raw(GS, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30); // print
}

function barcodeEan13(digits) {
  raw(GS, 0x68, 80); // height
  raw(GS, 0x77, 2); // module width
  raw(GS, 0x48, 2); // HRI below
  raw(GS, 0x6b, 67, digits.length, encode(digits)); // GS k m=67 (EAN13) n d1..dn
}

function logo(width = 192, height = 64) {
  // A simple generated raster "logo": a filled circle next to a receipt-like stack of bars.
  const rowBytes = width / 8;
  const bits = new Array(rowBytes * height).fill(0);
  const set = (x, y) => (bits[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - 32, dy = y - 32;
      const inCircle = dx * dx + dy * dy < 28 * 28 && dx * dx + dy * dy > 18 * 18;
      const inBars = x > 76 && x < 184 && (y % 12 < 6) && x < 76 + ((y * 7) % 108) + 20;
      if (inCircle || inBars) set(x, y);
    }
  }
  raw(GS, 0x76, 0x30, 0, rowBytes & 0xff, rowBytes >> 8, height & 0xff, height >> 8, bits);
}

// ---- the receipt ---------------------------------------------------------
raw(ESC, 0x40); // initialize
raw(ESC, 0x74, 3); // code page PC860 (Portuguese)
align(1);
logo();
line();
size(2, 2); bold(true); line('CAFÉ SIMULAÇÃO'); size(1, 1); bold(false);
line('Rua das Acácias, 123 - São João');
line('CNPJ 00.000.000/0001-00 · Tel (00) 0000-0000');
align(0);
rule('=');
invert(true); bold(true); text(' PEDIDO #0042 '); invert(false); bold(false); line('  Mesa 7 · Balcão');
line(`Emissão: ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`);
rule();
bold(true); cols2('QTD ITEM', 'VALOR'); bold(false);
cols2('2x Pão de queijo', 'R$ 12,00');
cols2('1x Café com leite (médio)', 'R$ 8,50');
cols2('1x Açaí 500 ml + granola', 'R$ 24,90');
font('B'); line('   obs: sem açúcar, ½ porção de mel, "bem gelado"'); font('A');
rule();
cols2('Subtotal', 'R$ 45,40');
cols2('Serviço (10%)', 'R$ 4,54');
size(1, 2); bold(true); cols2('TOTAL', 'R$ 49,94'); size(1, 1); bold(false);
underline(1); line('Pagamento: cartão de crédito'); underline(0);
rule();
align(1);
barcodeEan13('789123456789');
line();
qr('https://example.com/pedido/0042?obrigado=sim');
line('Consulte seu pedido pelo QR code');
font('B'); line('Não é documento fiscal · Simulação de impressão'); font('A');
line('Obrigado e volte sempre! ÀÉÍÓÚ àéíóú ãõ ç');
raw(ESC, 0x64, 4); // feed 4 lines
raw(GS, 0x56, 66, 0); // feed and partial cut
raw(ESC, 0x70, 0, 50, 250); // open cash drawer (pin 2)

const bytes = Buffer.from(out);
if (toStdout) {
  process.stdout.write(bytes);
} else {
  const sock = net.createConnection({ host, port: Number(port) }, () => {
    sock.end(bytes, () => console.log(`sent ${bytes.length} bytes to ${host}:${port}`));
  });
  sock.on('error', (err) => {
    console.error(`could not print: ${err.message}`);
    process.exitCode = 1;
  });
}

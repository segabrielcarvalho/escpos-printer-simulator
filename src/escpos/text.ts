import type { Block, RenderedDocument } from './model.ts';

const COLUMN_DOTS = 12; // font A cell width

function placeLine(block: Extract<Block, { type: 'line' }>, columns: number): string {
  const cells: string[] = [];
  for (const seg of block.segments) {
    const factor = Math.max(1, Math.round(seg.cellWidth / COLUMN_DOTS));
    let col = Math.round(seg.x / COLUMN_DOTS);
    for (const ch of seg.text) {
      cells[col] = ch;
      for (let k = 1; k < factor; k++) cells[col + k] = cells[col + k] ?? '';
      col += factor;
    }
  }
  let line = '';
  for (let i = 0; i < cells.length; i++) line += cells[i] ?? ' ';
  line = line.replace(/\s+$/, '');
  const area = Math.max(1, Math.round(block.areaWidth / COLUMN_DOTS)) || columns;
  const margin = ' '.repeat(Math.round(block.marginLeft / COLUMN_DOTS));
  const width = [...line].length;
  if (block.align === 'center' && width < area) return margin + ' '.repeat(Math.floor((area - width) / 2)) + line;
  if (block.align === 'right' && width < area) return margin + ' '.repeat(area - width) + line;
  return margin + line;
}

function center(text: string, columns: number): string {
  const len = [...text].length;
  return len >= columns ? text : ' '.repeat(Math.floor((columns - len) / 2)) + text;
}

/**
 * Plain-text rendition of a document. Graphic elements become bracketed markers
 * on their own line, e.g. "[QR https://example.com]" or "[CUT]".
 */
export function renderText(doc: Pick<RenderedDocument, 'blocks' | 'columns'>): string {
  const out: string[] = [];
  const columns = doc.columns;
  for (const b of doc.blocks) {
    switch (b.type) {
      case 'line':
        out.push(placeLine(b, columns));
        break;
      case 'feed': {
        const lines = Math.min(5, Math.max(1, Math.round(b.dots / 30)));
        for (let i = 0; i < lines; i++) out.push('');
        break;
      }
      case 'cut':
        out.push(b.partial ? '[PARTIAL CUT]' : '[CUT]');
        break;
      case 'drawer':
        out.push(`[DRAWER pin ${b.pin}]`);
        break;
      case 'beep':
        out.push('[BEEP]');
        break;
      case 'barcode':
        out.push(center(`[BARCODE ${b.symbology} ${b.error ? b.data : b.hri || b.data}]`, columns));
        break;
      case 'qr':
        out.push(center(`[QR ${b.data}]`, columns));
        break;
      case 'image':
        out.push(center(`[IMAGE ${b.width * b.scaleX}x${b.height * b.scaleY}]`, columns));
        break;
      case 'placeholder':
        out.push(center(`[${b.label}${b.detail ? ` ${b.detail}` : ''}]`, columns));
        break;
    }
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n') + (out.length ? '\n' : '');
}

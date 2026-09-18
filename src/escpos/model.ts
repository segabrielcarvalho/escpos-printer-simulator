/**
 * Render model produced by the ESC/POS decoder.
 *
 * All geometry is expressed in printer dots (the printer's native resolution,
 * roughly 203 dpi / 8 dots per mm on common thermal printers). The web UI draws
 * this model onto a canvas; the text renderer turns it into plain text.
 */

export type Align = 'left' | 'center' | 'right';

export interface TextStyle {
  /** Font: A = 12x24 dots, B = 9x17 dots. */
  font: 'A' | 'B';
  bold: boolean;
  /** 0 = none, 1 = 1-dot, 2 = 2-dot underline. */
  underline: 0 | 1 | 2;
  /** White on black (GS B). */
  invert: boolean;
  /** Width multiplier 1..8 (GS ! / ESC !). */
  width: number;
  /** Height multiplier 1..8 (GS ! / ESC !). */
  height: number;
  /** Upside-down printing (ESC {). */
  upsideDown: boolean;
  /** 90 degree clockwise rotation (ESC V). */
  rotate90: boolean;
  /** Second colour (ESC r 1) - usually red on two-colour printers. */
  red: boolean;
}

export interface TextSegment {
  /** Horizontal position of the first character, in dots, relative to the line origin. */
  x: number;
  text: string;
  style: TextStyle;
  /** Width in dots of one character cell (including multipliers and right-side spacing). */
  cellWidth: number;
  /** Height in dots of one character cell (including multipliers). */
  cellHeight: number;
}

export interface LineBlock {
  type: 'line';
  align: Align;
  /** Left margin in dots (GS L). */
  marginLeft: number;
  /** Printable area width in dots (GS W / paper width). */
  areaWidth: number;
  segments: TextSegment[];
  /** Total advance of this line in dots (line spacing or tallest cell, whichever is larger). */
  advance: number;
  /** Height in dots of the tallest content cell. */
  contentHeight: number;
}

export interface FeedBlock {
  type: 'feed';
  /** Blank paper to advance, in dots. */
  dots: number;
}

export interface CutBlock {
  type: 'cut';
  partial: boolean;
  /** Paper fed before cutting, in dots. */
  feedDots: number;
}

export interface DrawerBlock {
  type: 'drawer';
  /** Connector pin: 2 or 5. */
  pin: 2 | 5;
  onMs: number;
  offMs: number;
}

export interface BeepBlock {
  type: 'beep';
  times: number;
  durationMs: number;
}

export interface BarcodeBlock {
  type: 'barcode';
  symbology: string;
  data: string;
  /** Module pattern: '1' = bar, '0' = space, one char per narrow module. Empty if invalid. */
  modules: string;
  /** Narrow module width in dots (GS w). */
  moduleWidth: number;
  /** Bar height in dots (GS h). */
  height: number;
  /** Human readable interpretation text (may include check digit). */
  hri: string;
  hriPosition: 'none' | 'above' | 'below' | 'both';
  hriFont: 'A' | 'B';
  align: Align;
  marginLeft: number;
  areaWidth: number;
  /** Set when the data could not be encoded; the UI shows the reason. */
  error?: string;
}

export interface QrBlock {
  type: 'qr';
  data: string;
  /** Row-major module matrix, '1' = dark. Empty when encoding failed. */
  rows: string[];
  moduleSize: number;
  ecLevel: 'L' | 'M' | 'Q' | 'H';
  version: number;
  align: Align;
  marginLeft: number;
  areaWidth: number;
  error?: string;
}

export interface ImageBlock {
  type: 'image';
  /** Source bitmap size in dots (before scaling). */
  width: number;
  height: number;
  scaleX: number;
  scaleY: number;
  /** 1 bit per pixel, MSB first, rows padded to whole bytes, base64 encoded. 1 = black. */
  bitmap: string;
  align: Align;
  marginLeft: number;
  areaWidth: number;
  source: 'GS v 0' | 'ESC *' | 'GS ( L' | 'GS 8 L';
}

/** A symbol the simulator recognised but cannot draw (e.g. PDF417). */
export interface PlaceholderBlock {
  type: 'placeholder';
  label: string;
  detail: string;
  align: Align;
}

export type Block =
  | LineBlock
  | FeedBlock
  | CutBlock
  | DrawerBlock
  | BeepBlock
  | BarcodeBlock
  | QrBlock
  | ImageBlock
  | PlaceholderBlock;

export type CommandKind = 'text' | 'control' | 'status' | 'unsupported' | 'incomplete';

export interface CommandLogEntry {
  /** Byte offset in the job stream. */
  offset: number;
  /** Raw bytes as spaced hex, truncated for long payloads. */
  hex: string;
  /** Mnemonic, e.g. "ESC a". */
  name: string;
  /** Human readable description, e.g. "Justification: center". */
  description: string;
  kind: CommandKind;
}

export interface RenderedDocument {
  /** Paper width in millimetres (for the UI only). */
  paperWidthMm: number;
  /** Printable width in dots. */
  dotsWidth: number;
  /** Font A columns. */
  columns: number;
  blocks: Block[];
  commands: CommandLogEntry[];
  /** True when the command log was truncated. */
  commandsTruncated: boolean;
  /** Plain text rendition (what a customer would read). */
  text: string;
  stats: {
    bytes: number;
    commands: number;
    unsupported: number;
    cuts: number;
    drawerKicks: number;
    barcodes: number;
    qrCodes: number;
    images: number;
    statusRequests: number;
  };
}

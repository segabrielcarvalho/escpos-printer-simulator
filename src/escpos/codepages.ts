import { CODE_PAGES, type CodePageDef } from './codepage-tables.ts';

export type { CodePageDef };
export { CODE_PAGES };

const byId = new Map<string, CodePageDef>();
const byEscT = new Map<number, CodePageDef>();
for (const page of CODE_PAGES) {
  byId.set(page.id, page);
  for (const n of page.escT) byEscT.set(n, page);
}

const ALIASES: Record<string, string> = {
  pc437: 'cp437', '437': 'cp437', ibm437: 'cp437',
  pc850: 'cp850', '850': 'cp850', ibm850: 'cp850',
  pc860: 'cp860', '860': 'cp860', ibm860: 'cp860',
  pc863: 'cp863', '863': 'cp863',
  pc865: 'cp865', '865': 'cp865',
  pc866: 'cp866', '866': 'cp866',
  pc852: 'cp852', '852': 'cp852',
  pc858: 'cp858', '858': 'cp858',
  wpc1252: 'cp1252', '1252': 'cp1252', 'windows-1252': 'cp1252',
  'iso-8859-15': 'iso8859-15', latin9: 'iso8859-15',
};

/** Resolves a code page by name ("cp850", "PC860", "1252"...). Returns undefined when unknown. */
export function findCodePage(name: string): CodePageDef | undefined {
  const key = name.trim().toLowerCase();
  return byId.get(key) ?? byId.get(ALIASES[key] ?? '');
}

/** Resolves the code page selected by `ESC t n`. */
export function codePageForEscT(n: number): CodePageDef | undefined {
  return byEscT.get(n);
}

export function decodeByte(page: CodePageDef, byte: number): string {
  if (byte < 0x80) return String.fromCharCode(byte);
  return page.high[byte - 0x80] ?? '�';
}

export function decodeBytes(page: CodePageDef, bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += decodeByte(page, b);
  return out;
}

/** Encodes text into the given code page; unmappable characters become '?'. */
export function encodeText(page: CodePageDef, text: string): Uint8Array {
  const out: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0x3f;
    if (code < 0x80) {
      out.push(code);
      continue;
    }
    const idx = page.high.indexOf(ch);
    out.push(idx >= 0 ? 0x80 + idx : 0x3f);
  }
  return Uint8Array.from(out);
}

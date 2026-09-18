/**
 * Status bytes returned to the host, following the Epson ESC/POS conventions
 * used by most thermal receipt printers (TM-T20/T88 family and compatibles).
 */

export interface PrinterConditions {
  coverOpen: boolean;
  paperOut: boolean;
  paperNearEnd: boolean;
  cutterError: boolean;
  drawerOpen: boolean;
}

export interface PrinterIdentity {
  manufacturer: string;
  model: string;
  serial: string;
  firmware: string;
}

/** A printer with the cover open, no paper or a cutter error goes offline. */
export function isOfflineByCondition(c: PrinterConditions): boolean {
  return c.coverOpen || c.paperOut || c.cutterError;
}

/**
 * DLE EOT n (real-time status). Returns null for values of n a real printer ignores.
 * Every response has bit 1 and bit 4 set and bits 0 and 7 clear (0x12 base).
 */
export function dleEotStatus(n: number, c: PrinterConditions): number | null {
  const offline = isOfflineByCondition(c);
  switch (n) {
    case 1: // printer status
      return 0x12 | (c.drawerOpen ? 0x04 : 0) | (offline ? 0x08 : 0);
    case 2: // offline cause
      return 0x12 | (c.coverOpen ? 0x04 : 0) | (c.paperOut ? 0x20 : 0) | (c.cutterError ? 0x40 : 0);
    case 3: // error cause
      return 0x12 | (c.cutterError ? 0x08 : 0);
    case 4: // continuous paper (roll) sensor
      return 0x12 | (c.paperNearEnd || c.paperOut ? 0x0c : 0) | (c.paperOut ? 0x60 : 0);
    default:
      return null;
  }
}

/** GS r n (transmit status). n is 1, 2 or 4 (the 49/50/52 forms are normalised by the decoder). */
export function gsRStatus(n: number, c: PrinterConditions): number | null {
  switch (n) {
    case 1: // paper sensor
      return (c.paperNearEnd || c.paperOut ? 0x03 : 0) | (c.paperOut ? 0x0c : 0);
    case 2: // drawer kick-out connector (pin 3)
      return c.drawerOpen ? 0x01 : 0x00;
    case 4: // ink (not applicable to thermal printers)
      return 0x00;
    default:
      return null;
  }
}

/** Automatic Status Back (GS a) 4-byte block. */
export function asbStatus(c: PrinterConditions): Uint8Array {
  const offline = isOfflineByCondition(c);
  const b1 = 0x10 | (c.drawerOpen ? 0x04 : 0) | (offline ? 0x08 : 0) | (c.coverOpen ? 0x20 : 0);
  const b2 = (c.cutterError ? 0x08 : 0);
  const b3 = (c.paperNearEnd || c.paperOut ? 0x03 : 0) | (c.paperOut ? 0x0c : 0);
  const b4 = 0x00;
  return Uint8Array.from([b1, b2, b3, b4]);
}

/** GS I n (transmit printer ID). Returns null when n is not answered. */
export function gsIResponse(n: number, id: PrinterIdentity): Uint8Array | null {
  const block = (s: string): Uint8Array => Uint8Array.from([0x5f, ...Buffer.from(s, 'latin1'), 0x00]);
  switch (n) {
    case 1: case 49: return Uint8Array.of(0x20); // model ID
    case 2: case 50: return Uint8Array.of(0x02); // type ID: autocutter present
    case 3: case 51: return Uint8Array.of(0x40); // ROM version ID
    case 65: return block(id.firmware);
    case 66: return block(id.manufacturer);
    case 67: return block(id.model);
    case 68: return block(id.serial);
    case 69: return block('ANK');
    default: return null;
  }
}

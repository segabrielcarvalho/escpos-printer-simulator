/**
 * Read-only SNMP v1/v2c agent exposing the objects printer discovery tools ask
 * for: MIB-II system group, a single interface, the Host Resources device and
 * printer tables (RFC 2790) and a few Printer MIB (RFC 3805) objects. Status
 * objects follow the printer panel (paper out, cover open, offline...).
 *
 * Supports GetRequest, GetNextRequest (snmpwalk) and GetBulkRequest (v2c).
 * SetRequest is answered with a read-only error. SNMPv3 is ignored.
 */
import dgram from 'node:dgram';
import os from 'node:os';
import { isOfflineByCondition } from '../printer/status.ts';
import type { VirtualPrinter } from '../printer/printer.ts';

// ------------------------------------------------------------------ BER

export const TAG = {
  INTEGER: 0x02,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  SEQUENCE: 0x30,
  IP_ADDRESS: 0x40,
  COUNTER32: 0x41,
  GAUGE32: 0x42,
  TIMETICKS: 0x43,
  NO_SUCH_OBJECT: 0x80,
  NO_SUCH_INSTANCE: 0x81,
  END_OF_MIB_VIEW: 0x82,
  GET: 0xa0,
  GET_NEXT: 0xa1,
  RESPONSE: 0xa2,
  SET: 0xa3,
  GET_BULK: 0xa5,
} as const;

export type Oid = number[];

export type SnmpValue =
  | { type: 'integer'; value: number }
  | { type: 'string'; value: Buffer | string }
  | { type: 'oid'; value: Oid }
  | { type: 'timeticks'; value: number }
  | { type: 'counter32'; value: number }
  | { type: 'gauge32'; value: number }
  | { type: 'null' }
  | { type: 'noSuchObject' }
  | { type: 'noSuchInstance' }
  | { type: 'endOfMibView' };

interface Tlv {
  tag: number;
  value: Buffer;
  next: number;
}

export function readTlv(buf: Buffer, offset: number): Tlv {
  if (offset + 2 > buf.length) throw new Error('truncated TLV');
  const tag = buf[offset]!;
  let len = buf[offset + 1]!;
  let pos = offset + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || pos + n > buf.length) throw new Error('bad length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos + i]!;
    pos += n;
  }
  if (pos + len > buf.length) throw new Error('truncated value');
  return { tag, value: buf.subarray(pos, pos + len), next: pos + len };
}

function readSequence(buf: Buffer): Tlv[] {
  const out: Tlv[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const t = readTlv(buf, pos);
    out.push(t);
    pos = t.next;
  }
  return out;
}

export function decodeInteger(b: Buffer): number {
  if (b.length === 0) return 0;
  const unsigned = BigInt(`0x${b.toString('hex')}`);
  return Number(BigInt.asIntN(8 * b.length, unsigned));
}

export function decodeOid(b: Buffer): Oid {
  if (b.length === 0) return [];
  const first = b[0]!;
  const oid: Oid = first < 80 ? [Math.floor(first / 40), first % 40] : [2, first - 80];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + (b[i]! & 0x7f);
    if (!(b[i]! & 0x80)) {
      oid.push(v);
      v = 0;
    }
  }
  return oid;
}

function encodeLength(n: number): Buffer {
  if (n < 0x80) return Buffer.of(n);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function tlv(tag: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.of(tag), encodeLength(value.length), value]);
}

function encodeSignedInteger(n: number): Buffer {
  let big = BigInt(Math.trunc(n));
  const bytes: number[] = [];
  for (;;) {
    bytes.unshift(Number(big & 0xffn));
    const rest = big >> 8n;
    const sign = bytes[0]! & 0x80;
    if ((rest === 0n && !sign) || (rest === -1n && sign)) break;
    big = rest;
  }
  return Buffer.from(bytes);
}

function encodeUnsigned(n: number): Buffer {
  const v = Math.max(0, Math.trunc(n)) >>> 0;
  const bytes: number[] = [];
  let x = v;
  do {
    bytes.unshift(x & 0xff);
    x = Math.floor(x / 256);
  } while (x > 0);
  if (bytes[0]! & 0x80) bytes.unshift(0);
  return Buffer.from(bytes);
}

export function encodeOid(oid: Oid): Buffer {
  if (oid.length < 2) return Buffer.of(0);
  const out: number[] = [oid[0]! * 40 + oid[1]!];
  for (const n of oid.slice(2)) {
    const stack = [n & 0x7f];
    let v = Math.floor(n / 128);
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(...stack);
  }
  return Buffer.from(out);
}

export function encodeValue(v: SnmpValue): Buffer {
  switch (v.type) {
    case 'integer': return tlv(TAG.INTEGER, encodeSignedInteger(v.value));
    case 'string': return tlv(TAG.OCTET_STRING, Buffer.isBuffer(v.value) ? v.value : Buffer.from(v.value, 'utf8'));
    case 'oid': return tlv(TAG.OID, encodeOid(v.value));
    case 'timeticks': return tlv(TAG.TIMETICKS, encodeUnsigned(v.value));
    case 'counter32': return tlv(TAG.COUNTER32, encodeUnsigned(v.value));
    case 'gauge32': return tlv(TAG.GAUGE32, encodeUnsigned(v.value));
    case 'null': return tlv(TAG.NULL, Buffer.alloc(0));
    case 'noSuchObject': return tlv(TAG.NO_SUCH_OBJECT, Buffer.alloc(0));
    case 'noSuchInstance': return tlv(TAG.NO_SUCH_INSTANCE, Buffer.alloc(0));
    case 'endOfMibView': return tlv(TAG.END_OF_MIB_VIEW, Buffer.alloc(0));
  }
}

export function parseOid(s: string): Oid {
  return s.replace(/^\./, '').split('.').filter(Boolean).map((n) => {
    const v = Number(n);
    if (!Number.isInteger(v) || v < 0) throw new Error(`invalid OID "${s}"`);
    return v;
  });
}

export function compareOid(a: Oid, b: Oid): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

// ------------------------------------------------------------------ messages

export interface SnmpRequest {
  version: number;
  community: string;
  pduType: number;
  requestId: number;
  /** error-status, or non-repeaters for GetBulk. */
  field2: number;
  /** error-index, or max-repetitions for GetBulk. */
  field3: number;
  oids: Oid[];
}

export function parseRequest(buf: Buffer): SnmpRequest {
  const msg = readTlv(buf, 0);
  if (msg.tag !== TAG.SEQUENCE) throw new Error('not an SNMP message');
  const [ver, comm, pdu] = readSequence(msg.value);
  if (!ver || !comm || !pdu || ver.tag !== TAG.INTEGER || comm.tag !== TAG.OCTET_STRING) throw new Error('bad header');
  const [rid, f2, f3, vbl] = readSequence(pdu.value);
  if (!rid || !f2 || !f3 || !vbl) throw new Error('bad PDU');
  const oids: Oid[] = [];
  for (const vb of readSequence(vbl.value)) {
    const [name] = readSequence(vb.value);
    if (!name || name.tag !== TAG.OID) throw new Error('bad varbind');
    oids.push(decodeOid(name.value));
  }
  return {
    version: decodeInteger(ver.value),
    community: comm.value.toString('utf8'),
    pduType: pdu.tag,
    requestId: decodeInteger(rid.value),
    field2: decodeInteger(f2.value),
    field3: decodeInteger(f3.value),
    oids,
  };
}

export function encodeResponse(
  req: Pick<SnmpRequest, 'version' | 'community' | 'requestId'>,
  varbinds: { oid: Oid; value: SnmpValue }[],
  errorStatus = 0,
  errorIndex = 0,
): Buffer {
  const vbs = varbinds.map((vb) => tlv(TAG.SEQUENCE, Buffer.concat([tlv(TAG.OID, encodeOid(vb.oid)), encodeValue(vb.value)])));
  const pdu = tlv(
    TAG.RESPONSE,
    Buffer.concat([
      tlv(TAG.INTEGER, encodeSignedInteger(req.requestId)),
      tlv(TAG.INTEGER, encodeSignedInteger(errorStatus)),
      tlv(TAG.INTEGER, encodeSignedInteger(errorIndex)),
      tlv(TAG.SEQUENCE, Buffer.concat(vbs)),
    ]),
  );
  return tlv(
    TAG.SEQUENCE,
    Buffer.concat([tlv(TAG.INTEGER, encodeSignedInteger(req.version)), tlv(TAG.OCTET_STRING, Buffer.from(req.community, 'utf8')), pdu]),
  );
}

// ------------------------------------------------------------------ MIB

export const OIDS = {
  sysDescr: '1.3.6.1.2.1.1.1.0',
  sysObjectID: '1.3.6.1.2.1.1.2.0',
  sysUpTime: '1.3.6.1.2.1.1.3.0',
  sysContact: '1.3.6.1.2.1.1.4.0',
  sysName: '1.3.6.1.2.1.1.5.0',
  sysLocation: '1.3.6.1.2.1.1.6.0',
  sysServices: '1.3.6.1.2.1.1.7.0',
  ifNumber: '1.3.6.1.2.1.2.1.0',
  ifEntry: '1.3.6.1.2.1.2.2.1',
  hrDeviceEntry: '1.3.6.1.2.1.25.3.2.1',
  hrPrinterEntry: '1.3.6.1.2.1.25.3.5.1',
  hrDevicePrinter: '1.3.6.1.2.1.25.3.1.5',
  prtGeneralEntry: '1.3.6.1.2.1.43.5.1.1',
  prtConsoleDisplayBufferText: '1.3.6.1.2.1.43.16.5.1.2',
} as const;

/** hrPrinterDetectedErrorState bits (RFC 3805): first octet, MSB = bit 0. */
export const ERROR_BITS = {
  lowPaper: 0x80,
  noPaper: 0x40,
  lowToner: 0x20,
  noToner: 0x10,
  doorOpen: 0x08,
  jammed: 0x04,
  offline: 0x02,
  serviceRequested: 0x01,
} as const;

export interface SnmpOptions {
  port: number;
  community: string;
  sysObjectId: string;
  sysLocation: string;
  sysContact: string;
  hostname: string;
  version: string;
  printers: VirtualPrinter[];
  log: (msg: string) => void;
}

interface MibEntry {
  oid: Oid;
  get: () => SnmpValue;
}

function macAddress(): Buffer {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (!a.internal && a.mac && a.mac !== '00:00:00:00:00:00') {
        return Buffer.from(a.mac.split(':').map((h) => parseInt(h, 16)));
      }
    }
  }
  return Buffer.alloc(6);
}

export function printerStatusValues(p: VirtualPrinter): {
  deviceStatus: number;
  printerStatus: number;
  errorState: Buffer;
  display: string;
} {
  const info = p.info();
  const s = info.state;
  const offline = isOfflineByCondition(s) || s.mode === 'offline' || s.mode === 'hang';
  let bits = 0;
  if (s.paperNearEnd && !s.paperOut) bits |= ERROR_BITS.lowPaper;
  if (s.paperOut) bits |= ERROR_BITS.noPaper;
  if (s.coverOpen) bits |= ERROR_BITS.doorOpen;
  if (s.cutterError) bits |= ERROR_BITS.jammed | ERROR_BITS.serviceRequested;
  if (offline) bits |= ERROR_BITS.offline;
  // hrDeviceStatus: running(2), warning(3), down(5)
  const deviceStatus = offline ? 5 : s.paperNearEnd ? 3 : 2;
  // hrPrinterStatus: other(1), idle(3), printing(4)
  const printerStatus = offline ? 1 : info.stats.activeConnections > 0 ? 4 : 3;
  const display = s.paperOut ? 'PAPER OUT' : s.coverOpen ? 'COVER OPEN' : s.cutterError ? 'CUTTER ERROR' : offline ? 'OFFLINE' : s.paperNearEnd ? 'PAPER LOW' : 'READY';
  return { deviceStatus, printerStatus, errorState: Buffer.of(bits, 0), display };
}

export function buildMib(opts: Omit<SnmpOptions, 'port' | 'community' | 'log'>, startedAt: number): MibEntry[] {
  const first = opts.printers[0];
  const identity = first?.config.identity;
  const entries: MibEntry[] = [];
  const add = (oid: string, get: () => SnmpValue): void => {
    entries.push({ oid: parseOid(oid), get });
  };
  const str = (value: string): SnmpValue => ({ type: 'string', value });
  add(OIDS.sysDescr, () => str(`${identity?.manufacturer ?? 'ESC/POS'} ${identity?.model ?? 'printer'} - ESC/POS printer simulator ${opts.version}`));
  add(OIDS.sysObjectID, () => ({ type: 'oid', value: parseOid(opts.sysObjectId) }));
  add(OIDS.sysUpTime, () => ({ type: 'timeticks', value: Math.floor((Date.now() - startedAt) / 10) }));
  add(OIDS.sysContact, () => str(opts.sysContact));
  add(OIDS.sysName, () => str(opts.hostname));
  add(OIDS.sysLocation, () => str(opts.sysLocation));
  add(OIDS.sysServices, () => ({ type: 'integer', value: 72 }));
  add(OIDS.ifNumber, () => ({ type: 'integer', value: 1 }));
  const mac = macAddress();
  add(`${OIDS.ifEntry}.1.1`, () => ({ type: 'integer', value: 1 }));
  add(`${OIDS.ifEntry}.2.1`, () => str('eth0'));
  add(`${OIDS.ifEntry}.3.1`, () => ({ type: 'integer', value: 6 })); // ethernetCsmacd
  add(`${OIDS.ifEntry}.6.1`, () => ({ type: 'string', value: mac }));
  add(`${OIDS.ifEntry}.8.1`, () => ({ type: 'integer', value: 1 })); // ifOperStatus up

  opts.printers.forEach((p, i) => {
    const idx = i + 1;
    const id = p.config.identity;
    add(`${OIDS.hrDeviceEntry}.1.${idx}`, () => ({ type: 'integer', value: idx }));
    add(`${OIDS.hrDeviceEntry}.2.${idx}`, () => ({ type: 'oid', value: parseOid(OIDS.hrDevicePrinter) }));
    add(`${OIDS.hrDeviceEntry}.3.${idx}`, () => str(`${id.manufacturer} ${id.model}`));
    add(`${OIDS.hrDeviceEntry}.4.${idx}`, () => ({ type: 'oid', value: [0, 0] }));
    add(`${OIDS.hrDeviceEntry}.5.${idx}`, () => ({ type: 'integer', value: printerStatusValues(p).deviceStatus }));
    add(`${OIDS.hrDeviceEntry}.6.${idx}`, () => ({ type: 'counter32', value: 0 }));
    add(`${OIDS.hrPrinterEntry}.1.${idx}`, () => ({ type: 'integer', value: printerStatusValues(p).printerStatus }));
    add(`${OIDS.hrPrinterEntry}.2.${idx}`, () => ({ type: 'string', value: printerStatusValues(p).errorState }));
    add(`${OIDS.prtGeneralEntry}.16.${idx}`, () => str(p.config.name));
    add(`${OIDS.prtGeneralEntry}.17.${idx}`, () => str(id.serial));
    add(`${OIDS.prtConsoleDisplayBufferText}.${idx}.1`, () => str(printerStatusValues(p).display));
  });
  entries.sort((a, b) => compareOid(a.oid, b.oid));
  return entries;
}

export class SnmpAgent {
  private readonly opts: SnmpOptions;
  private socket: dgram.Socket | null = null;
  private readonly mib: MibEntry[];
  private warnedCommunity = false;

  constructor(opts: SnmpOptions) {
    this.opts = opts;
    this.mib = buildMib(opts, Date.now());
  }

  get port(): number {
    const a = this.socket?.address();
    return a ? a.port : this.opts.port;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      socket.once('error', reject);
      socket.on('message', (msg, rinfo) => {
        const reply = this.handle(msg);
        if (reply) socket.send(reply, rinfo.port, rinfo.address);
      });
      socket.bind(this.opts.port, () => {
        socket.off('error', reject);
        socket.on('error', (err) => this.opts.log(`[snmp] ${err.message}`));
        this.socket = socket;
        this.opts.log(`[snmp] read-only agent on udp/${this.port} (community "${this.opts.community}", v1/v2c)`);
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    const s = this.socket;
    this.socket = null;
    if (!s) return Promise.resolve();
    return new Promise((resolve) => s.close(() => resolve()));
  }

  private get(oid: Oid): MibEntry | undefined {
    return this.mib.find((e) => compareOid(e.oid, oid) === 0);
  }

  private next(oid: Oid): MibEntry | undefined {
    return this.mib.find((e) => compareOid(e.oid, oid) > 0);
  }

  /** Handles one datagram; returns the response or null to stay silent. */
  handle(msg: Buffer): Buffer | null {
    let req: SnmpRequest;
    try {
      req = parseRequest(msg);
    } catch {
      return null;
    }
    if (req.version !== 0 && req.version !== 1) return null; // SNMPv3 not supported
    if (req.community !== this.opts.community) {
      if (!this.warnedCommunity) {
        this.opts.log(`[snmp] ignoring request with wrong community "${req.community}"`);
        this.warnedCommunity = true;
      }
      return null;
    }
    const v1 = req.version === 0;
    const noSuchName = 2;
    switch (req.pduType) {
      case TAG.GET: {
        const out: { oid: Oid; value: SnmpValue }[] = [];
        for (let i = 0; i < req.oids.length; i++) {
          const oid = req.oids[i]!;
          const e = this.get(oid);
          if (!e) {
            if (v1) return encodeResponse(req, req.oids.map((o) => ({ oid: o, value: { type: 'null' } })), noSuchName, i + 1);
            const isObject = this.mib.some((m) => compareOid(m.oid.slice(0, oid.length - 1), oid.slice(0, -1)) === 0);
            out.push({ oid, value: { type: isObject ? 'noSuchInstance' : 'noSuchObject' } });
          } else out.push({ oid, value: e.get() });
        }
        return encodeResponse(req, out);
      }
      case TAG.GET_NEXT: {
        const out: { oid: Oid; value: SnmpValue }[] = [];
        for (let i = 0; i < req.oids.length; i++) {
          const oid = req.oids[i]!;
          const e = this.next(oid);
          if (!e) {
            if (v1) return encodeResponse(req, req.oids.map((o) => ({ oid: o, value: { type: 'null' } })), noSuchName, i + 1);
            out.push({ oid, value: { type: 'endOfMibView' } });
          } else out.push({ oid: e.oid, value: e.get() });
        }
        return encodeResponse(req, out);
      }
      case TAG.GET_BULK: {
        if (v1) return null;
        const nonRepeaters = Math.max(0, req.field2);
        const maxRep = Math.min(Math.max(0, req.field3), 50);
        const out: { oid: Oid; value: SnmpValue }[] = [];
        req.oids.slice(0, nonRepeaters).forEach((oid) => {
          const e = this.next(oid);
          out.push(e ? { oid: e.oid, value: e.get() } : { oid, value: { type: 'endOfMibView' } });
        });
        const cursors = req.oids.slice(nonRepeaters);
        for (let r = 0; r < maxRep && cursors.length > 0; r++) {
          for (let i = 0; i < cursors.length; i++) {
            const e = this.next(cursors[i]!);
            if (e) {
              out.push({ oid: e.oid, value: e.get() });
              cursors[i] = e.oid;
            } else out.push({ oid: cursors[i]!, value: { type: 'endOfMibView' } });
          }
        }
        return encodeResponse(req, out);
      }
      case TAG.SET: {
        // v1: noSuchName (the agent is read-only); v2c: notWritable(17)
        return encodeResponse(req, req.oids.map((o) => ({ oid: o, value: { type: 'null' } })), v1 ? noSuchName : 17, 1);
      }
      default:
        return null;
    }
  }
}

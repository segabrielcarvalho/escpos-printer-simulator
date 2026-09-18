/**
 * Minimal mDNS / DNS-SD responder (RFC 6762 / RFC 6763) that advertises each
 * virtual printer as `_pdl-datastream._tcp` (raw port 9100 printing), the
 * service type used by operating systems and POS software to find network
 * printers.
 *
 * Supported: multicast queries, QU (unicast-response) questions, legacy
 * unicast queries (e.g. `dig -p 5353 @224.0.0.251`), start-up announcements
 * and goodbye packets. Not implemented: probing / conflict resolution, known
 * answer suppression, IPv6.
 */
import dgram from 'node:dgram';
import os from 'node:os';
import type { VirtualPrinter } from '../printer/printer.ts';

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;

export const TYPE = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33, NSEC: 47, ANY: 255 } as const;
const CLASS_IN = 1;
const CACHE_FLUSH = 0x8000;

export const SERVICE_TYPE = '_pdl-datastream._tcp.local';
const SERVICES_META = '_services._dns-sd._udp.local';

export interface MdnsOptions {
  hostname: string;
  advertiseIp: string | null;
  printers: VirtualPrinter[];
  httpPort: number;
  log: (msg: string) => void;
}

export interface DnsQuestion {
  name: string;
  type: number;
  unicastResponse: boolean;
}

export interface DnsRecord {
  name: string;
  type: number;
  ttl: number;
  /** Unique records get the cache-flush bit in multicast responses. */
  unique: boolean;
  data: Buffer;
}

// ------------------------------------------------------------------ wire format

export function encodeName(name: string): Buffer {
  const parts: Buffer[] = [];
  for (const label of name.replace(/\.$/, '').split('.')) {
    const bytes = Buffer.from(label, 'utf8');
    if (bytes.length > 63) throw new Error(`DNS label too long: ${label}`);
    parts.push(Buffer.of(bytes.length), bytes);
  }
  parts.push(Buffer.of(0));
  return Buffer.concat(parts);
}

export function readName(buf: Buffer, offset: number): [string, number] {
  const labels: string[] = [];
  let pos = offset;
  let end = -1;
  let jumps = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error('truncated name');
    const len = buf[pos]!;
    if (len === 0) {
      pos++;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error('truncated pointer');
      if (end < 0) end = pos + 2;
      pos = ((len & 0x3f) << 8) | buf[pos + 1]!;
      if (++jumps > 32) throw new Error('compression loop');
      continue;
    }
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return [labels.join('.'), end >= 0 ? end : pos];
}

export function parseQuery(buf: Buffer): { id: number; isResponse: boolean; questions: DnsQuestion[] } {
  if (buf.length < 12) throw new Error('short packet');
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qd = buf.readUInt16BE(4);
  const questions: DnsQuestion[] = [];
  let pos = 12;
  for (let i = 0; i < qd; i++) {
    const [name, next] = readName(buf, pos);
    if (next + 4 > buf.length) throw new Error('truncated question');
    const type = buf.readUInt16BE(next);
    const klass = buf.readUInt16BE(next + 2);
    questions.push({ name, type, unicastResponse: (klass & 0x8000) !== 0 });
    pos = next + 4;
  }
  return { id, isResponse: (flags & 0x8000) !== 0, questions };
}

function encodeRecord(r: DnsRecord, cacheFlush: boolean, ttlCap?: number): Buffer {
  const head = Buffer.alloc(10);
  head.writeUInt16BE(r.type, 0);
  head.writeUInt16BE(CLASS_IN | (cacheFlush && r.unique ? CACHE_FLUSH : 0), 2);
  head.writeUInt32BE(ttlCap !== undefined ? Math.min(r.ttl, ttlCap) : r.ttl, 4);
  head.writeUInt16BE(r.data.length, 8);
  return Buffer.concat([encodeName(r.name), head, r.data]);
}

export function encodeResponse(
  answers: DnsRecord[],
  additionals: DnsRecord[],
  opts: { id?: number; legacyQuestions?: DnsQuestion[]; ttlCap?: number } = {},
): Buffer {
  const legacy = opts.legacyQuestions !== undefined;
  const header = Buffer.alloc(12);
  header.writeUInt16BE(opts.id ?? 0, 0);
  header.writeUInt16BE(0x8400, 2); // response, authoritative
  header.writeUInt16BE(opts.legacyQuestions?.length ?? 0, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(additionals.length, 10);
  const parts: Buffer[] = [header];
  for (const q of opts.legacyQuestions ?? []) {
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(q.type, 0);
    tail.writeUInt16BE(CLASS_IN, 2);
    parts.push(encodeName(q.name), tail);
  }
  for (const r of answers) parts.push(encodeRecord(r, !legacy, opts.ttlCap));
  for (const r of additionals) parts.push(encodeRecord(r, !legacy, opts.ttlCap));
  return Buffer.concat(parts);
}

function txtData(entries: string[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const b = Buffer.from(e, 'utf8').subarray(0, 255);
    parts.push(Buffer.of(b.length), b);
  }
  return parts.length ? Buffer.concat(parts) : Buffer.of(0);
}

function srvData(port: number, target: string): Buffer {
  const head = Buffer.alloc(6);
  head.writeUInt16BE(0, 0); // priority
  head.writeUInt16BE(0, 2); // weight
  head.writeUInt16BE(port, 4);
  return Buffer.concat([head, encodeName(target)]);
}

function ipv4Data(ip: string): Buffer {
  return Buffer.from(ip.split('.').map((n) => Number(n)));
}

/** First non-internal IPv4 address of this host/container. */
export function detectIpv4(): string | null {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
}

function escapeInstance(name: string): string {
  // Dots inside an instance name would split labels; replace them.
  return name.replace(/\./g, '-').slice(0, 63);
}

// ------------------------------------------------------------------ responder

export class MdnsResponder {
  private readonly opts: MdnsOptions;
  private socket: dgram.Socket | null = null;
  private ip = '';
  private readonly hostFqdn: string;
  private timers: NodeJS.Timeout[] = [];

  constructor(opts: MdnsOptions) {
    this.opts = opts;
    this.hostFqdn = `${opts.hostname}.local`;
  }

  get address(): string {
    return this.ip;
  }

  instanceName(p: VirtualPrinter): string {
    return `${escapeInstance(p.config.name)}.${SERVICE_TYPE}`;
  }

  /** All records this host owns, grouped for answering. */
  records(): { host: DnsRecord; services: { ptr: DnsRecord; srv: DnsRecord; txt: DnsRecord }[]; meta: DnsRecord } {
    const host: DnsRecord = { name: this.hostFqdn, type: TYPE.A, ttl: 120, unique: true, data: ipv4Data(this.ip) };
    const services = this.opts.printers.map((p) => {
      const instance = this.instanceName(p);
      const id = p.config.identity;
      const txt = txtData([
        'txtvers=1',
        'qtotal=1',
        `ty=${id.manufacturer} ${id.model}`,
        `product=(${id.model})`,
        `usb_MFG=${id.manufacturer}`,
        `usb_MDL=${id.model}`,
        'pdl=application/vnd.escpos',
        `note=${p.config.paperWidthMm}mm ESC/POS thermal printer`,
        `adminurl=http://${this.ip}:${this.opts.httpPort}/`,
        `priority=${50}`,
      ]);
      return {
        ptr: { name: SERVICE_TYPE, type: TYPE.PTR, ttl: 4500, unique: false, data: encodeName(instance) },
        srv: { name: instance, type: TYPE.SRV, ttl: 120, unique: true, data: srvData(p.port, this.hostFqdn) },
        txt: { name: instance, type: TYPE.TXT, ttl: 4500, unique: true, data: txt },
      };
    });
    const meta: DnsRecord = { name: SERVICES_META, type: TYPE.PTR, ttl: 4500, unique: false, data: encodeName(SERVICE_TYPE) };
    return { host, services, meta };
  }

  /** Computes answers + additionals for a set of questions (exported for tests). */
  answer(questions: DnsQuestion[]): { answers: DnsRecord[]; additionals: DnsRecord[] } {
    const { host, services, meta } = this.records();
    const answers: DnsRecord[] = [];
    const additionals: DnsRecord[] = [];
    const add = (list: DnsRecord[], r: DnsRecord): void => {
      if (!answers.includes(r) && !list.includes(r)) list.push(r);
    };
    const eq = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
    const matches = (q: DnsQuestion, t: number): boolean => q.type === t || q.type === TYPE.ANY;
    for (const q of questions) {
      if (eq(q.name, SERVICES_META) && matches(q, TYPE.PTR)) add(answers, meta);
      if (eq(q.name, SERVICE_TYPE) && matches(q, TYPE.PTR)) {
        for (const s of services) {
          add(answers, s.ptr);
          add(additionals, s.srv);
          add(additionals, s.txt);
        }
        add(additionals, host);
      }
      for (const s of services) {
        const instance = s.srv.name;
        if (!eq(q.name, instance)) continue;
        if (matches(q, TYPE.SRV)) {
          add(answers, s.srv);
          add(additionals, host);
        }
        if (matches(q, TYPE.TXT)) add(answers, s.txt);
      }
      if (eq(q.name, this.hostFqdn) && matches(q, TYPE.A)) add(answers, host);
    }
    // An answer never needs to be repeated as an additional record.
    return { answers, additionals: additionals.filter((r) => !answers.includes(r)) };
  }

  start(): Promise<void> {
    const ip = this.opts.advertiseIp ?? detectIpv4();
    if (!ip) return Promise.reject(new Error('no IPv4 address to advertise (set ADVERTISE_IP)'));
    this.ip = ip;
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.once('error', reject);
      socket.on('message', (msg, rinfo) => this.onMessage(msg, rinfo));
      socket.bind(MDNS_PORT, () => {
        socket.off('error', reject);
        socket.on('error', (err) => this.opts.log(`[mdns] ${err.message}`));
        try {
          try {
            socket.addMembership(MDNS_ADDR, ip);
          } catch {
            socket.addMembership(MDNS_ADDR); // ADVERTISE_IP is not a local address: use the default interface
          }
          socket.setMulticastTTL(255);
          socket.setMulticastLoopback(true);
          try {
            socket.setMulticastInterface(ip);
          } catch {
            /* keep default interface */
          }
        } catch (err) {
          socket.close();
          reject(err);
          return;
        }
        this.socket = socket;
        this.opts.log(
          `[mdns] advertising ${this.opts.printers.map((p) => `"${p.config.name}" (${SERVICE_TYPE}:${p.port})`).join(', ')} as ${this.hostFqdn} -> ${ip}`,
        );
        this.announce();
        resolve();
      });
    });
  }

  private announce(): void {
    const send = (): void => {
      const { host, services, meta } = this.records();
      const answers = [meta, ...services.flatMap((s) => [s.ptr, s.srv, s.txt]), host];
      this.sendMulticast(encodeResponse(answers, []));
    };
    send();
    this.timers.push(setTimeout(send, 1000), setTimeout(send, 3000));
    for (const t of this.timers) t.unref();
  }

  private sendMulticast(packet: Buffer): void {
    this.socket?.send(packet, MDNS_PORT, MDNS_ADDR);
  }

  private onMessage(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    let query;
    try {
      query = parseQuery(msg);
    } catch {
      return;
    }
    if (query.isResponse || query.questions.length === 0) return;
    const { answers, additionals } = this.answer(query.questions);
    if (answers.length === 0) return;
    if (rinfo.port !== MDNS_PORT) {
      // Legacy unicast query (RFC 6762 section 6.7): reply directly, echo id and questions, short TTLs.
      const packet = encodeResponse(answers, additionals, { id: query.id, legacyQuestions: query.questions, ttlCap: 10 });
      this.socket?.send(packet, rinfo.port, rinfo.address);
      return;
    }
    const packet = encodeResponse(answers, additionals);
    if (query.questions.every((q) => q.unicastResponse)) this.socket?.send(packet, rinfo.port, rinfo.address);
    else this.sendMulticast(packet);
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    const socket = this.socket;
    if (!socket) return;
    // Goodbye: same records with TTL 0.
    const { host, services } = this.records();
    const bye = [...services.flatMap((s) => [s.ptr, s.srv, s.txt]), host].map((r) => ({ ...r, ttl: 0 }));
    await new Promise<void>((resolve) => socket.send(encodeResponse(bye, []), MDNS_PORT, MDNS_ADDR, () => resolve()));
    this.socket = null;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }
}

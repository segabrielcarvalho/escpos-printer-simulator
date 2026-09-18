import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { after, before, describe, test } from 'node:test';
import { buildPrinter } from '../src/config.ts';
import { encodeName, MdnsResponder, parseQuery, readName, SERVICE_TYPE, TYPE } from '../src/discovery/mdns.ts';
import {
  compareOid, decodeInteger, decodeOid, encodeOid, encodeValue, parseOid, parseRequest, readTlv, SnmpAgent, tlv, TAG,
} from '../src/discovery/snmp.ts';
import { VirtualPrinter } from '../src/printer/printer.ts';

function makePrinter(name = 'Front desk', port = 9100): VirtualPrinter {
  const cfg = buildPrinter({ id: name, name, port }, 0, {}, '127.0.0.1');
  return new VirtualPrinter(cfg, { drawerOpenMs: 0, idleTimeoutMs: 0, maxJobBytes: 1 << 20 });
}

// ---------------------------------------------------------------- SNMP helpers

function snmpRequest(pdu: number, oids: string[], opts: { version?: number; community?: string; f2?: number; f3?: number } = {}): Buffer {
  const int = (n: number): Buffer => tlv(TAG.INTEGER, Buffer.of(n));
  const vbs = oids.map((o) => tlv(TAG.SEQUENCE, Buffer.concat([tlv(TAG.OID, encodeOid(parseOid(o))), tlv(TAG.NULL, Buffer.alloc(0))])));
  const body = tlv(pdu, Buffer.concat([int(42), int(opts.f2 ?? 0), int(opts.f3 ?? 0), tlv(TAG.SEQUENCE, Buffer.concat(vbs))]));
  return tlv(TAG.SEQUENCE, Buffer.concat([int(opts.version ?? 1), tlv(TAG.OCTET_STRING, Buffer.from(opts.community ?? 'public')), body]));
}

interface Varbind { oid: string; tag: number; value: Buffer }

function parseResponse(buf: Buffer): { errorStatus: number; errorIndex: number; varbinds: Varbind[] } {
  const msg = readTlv(buf, 0);
  let pos = 0;
  const seq: ReturnType<typeof readTlv>[] = [];
  while (pos < msg.value.length) {
    const t = readTlv(msg.value, pos);
    seq.push(t);
    pos = t.next;
  }
  const pdu = seq[2]!;
  assert.equal(pdu.tag, TAG.RESPONSE);
  const parts: ReturnType<typeof readTlv>[] = [];
  pos = 0;
  while (pos < pdu.value.length) {
    const t = readTlv(pdu.value, pos);
    parts.push(t);
    pos = t.next;
  }
  const varbinds: Varbind[] = [];
  pos = 0;
  const list = parts[3]!.value;
  while (pos < list.length) {
    const vb = readTlv(list, pos);
    const name = readTlv(vb.value, 0);
    const value = readTlv(vb.value, name.next);
    varbinds.push({ oid: decodeOid(name.value).join('.'), tag: value.tag, value: value.value });
    pos = vb.next;
  }
  return { errorStatus: decodeInteger(parts[1]!.value), errorIndex: decodeInteger(parts[2]!.value), varbinds };
}

describe('SNMP BER encoding', () => {
  test('OID round trip, including multi-byte sub-identifiers', () => {
    for (const s of ['1.3.6.1.2.1.1.1.0', '1.3.6.1.4.1.8072.3.2.10', '1.3.6.1.2.1.43.5.1.1.16.1', '0.0']) {
      assert.equal(decodeOid(encodeOid(parseOid(s))).join('.'), s);
    }
  });

  test('integers are minimal two\'s complement', () => {
    assert.deepEqual([...encodeValue({ type: 'integer', value: 0 })], [2, 1, 0]);
    assert.deepEqual([...encodeValue({ type: 'integer', value: 128 })], [2, 2, 0, 128]);
    assert.deepEqual([...encodeValue({ type: 'integer', value: -1 })], [2, 1, 0xff]);
    assert.equal(decodeInteger(Buffer.of(0xff, 0x7f)), -129);
  });

  test('OID ordering for GetNext', () => {
    assert.ok(compareOid(parseOid('1.3.6.1.2.1.1.1.0'), parseOid('1.3.6.1.2.1.1.2.0')) < 0);
    assert.ok(compareOid(parseOid('1.3.6.1.2.1.1'), parseOid('1.3.6.1.2.1.1.1.0')) < 0);
  });

  test('request parsing', () => {
    const r = parseRequest(snmpRequest(TAG.GET, ['1.3.6.1.2.1.1.5.0']));
    assert.deepEqual([r.version, r.community, r.pduType, r.requestId], [1, 'public', TAG.GET, 42]);
    assert.equal(r.oids[0]!.join('.'), '1.3.6.1.2.1.1.5.0');
  });
});

describe('SNMP agent', () => {
  const printer = makePrinter('Front desk');
  const agent = new SnmpAgent({
    port: 0, community: 'public', sysObjectId: '1.3.6.1.4.1.8072.3.2.10', sysLocation: 'lab', sysContact: '',
    hostname: 'sim-host', version: '9.9.9', printers: [printer], log: () => {},
  });

  test('GetRequest for system and printer objects', () => {
    const res = parseResponse(agent.handle(snmpRequest(TAG.GET, [
      '1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.2.0', '1.3.6.1.2.1.1.5.0',
      '1.3.6.1.2.1.25.3.2.1.3.1', '1.3.6.1.2.1.43.5.1.1.16.1', '1.3.6.1.2.1.25.3.5.1.1.1', '1.3.6.1.2.1.25.3.5.1.2.1',
    ]))!);
    assert.equal(res.errorStatus, 0);
    const [descr, objId, name, devDescr, prtName, prtStatus, errState] = res.varbinds;
    assert.match(descr!.value.toString(), /ESC\/POS printer simulator 9\.9\.9/);
    assert.equal(decodeOid(objId!.value).join('.'), '1.3.6.1.4.1.8072.3.2.10');
    assert.equal(name!.value.toString(), 'sim-host');
    assert.equal(devDescr!.value.toString(), 'ESC/POS Simulator Virtual Thermal Printer');
    assert.equal(prtName!.value.toString(), 'Front desk');
    assert.equal(decodeInteger(prtStatus!.value), 3); // idle
    assert.deepEqual([...errState!.value], [0, 0]);
  });

  test('printer status objects follow the panel: paper out + cover open', async () => {
    await printer.setState({ paperOut: true, coverOpen: true });
    const res = parseResponse(agent.handle(snmpRequest(TAG.GET, ['1.3.6.1.2.1.25.3.5.1.1.1', '1.3.6.1.2.1.25.3.5.1.2.1', '1.3.6.1.2.1.25.3.2.1.5.1']))!);
    assert.equal(decodeInteger(res.varbinds[0]!.value), 1); // other
    assert.equal(res.varbinds[1]!.value[0], 0x40 | 0x08 | 0x02); // noPaper | doorOpen | offline
    assert.equal(decodeInteger(res.varbinds[2]!.value), 5); // down
    await printer.setState({ paperOut: false, coverOpen: false, paperNearEnd: true });
    const low = parseResponse(agent.handle(snmpRequest(TAG.GET, ['1.3.6.1.2.1.25.3.5.1.2.1']))!);
    assert.equal(low.varbinds[0]!.value[0], 0x80); // lowPaper
    await printer.setState({ paperNearEnd: false });
  });

  test('GetNext walks the MIB in order and ends with endOfMibView (v2c)', () => {
    let oid = '1.3.6.1';
    const seen: string[] = [];
    for (let i = 0; i < 100; i++) {
      const vb = parseResponse(agent.handle(snmpRequest(TAG.GET_NEXT, [oid]))!).varbinds[0]!;
      if (vb.tag === TAG.END_OF_MIB_VIEW) break;
      seen.push(vb.oid);
      oid = vb.oid;
    }
    assert.ok(seen.includes('1.3.6.1.2.1.1.1.0'));
    assert.ok(seen.includes('1.3.6.1.2.1.43.5.1.1.16.1'));
    const sorted = [...seen].sort((a, b) => compareOid(parseOid(a), parseOid(b)));
    assert.deepEqual(seen, sorted);
  });

  test('GetBulk returns max-repetitions entries', () => {
    const res = parseResponse(agent.handle(snmpRequest(TAG.GET_BULK, ['1.3.6.1.2.1.1'], { f2: 0, f3: 5 }))!);
    assert.equal(res.varbinds.length, 5);
    assert.equal(res.varbinds[0]!.oid, '1.3.6.1.2.1.1.1.0');
  });

  test('unknown object: noSuchObject in v2c, noSuchName error in v1', () => {
    const v2 = parseResponse(agent.handle(snmpRequest(TAG.GET, ['1.3.6.1.2.1.99.0']))!);
    assert.equal(v2.varbinds[0]!.tag, TAG.NO_SUCH_OBJECT);
    const v1 = parseResponse(agent.handle(snmpRequest(TAG.GET, ['1.3.6.1.2.1.99.0'], { version: 0 }))!);
    assert.deepEqual([v1.errorStatus, v1.errorIndex], [2, 1]);
  });

  test('SetRequest is refused (read-only) and a wrong community is ignored', () => {
    const set = parseResponse(agent.handle(snmpRequest(TAG.SET, ['1.3.6.1.2.1.1.5.0']))!);
    assert.equal(set.errorStatus, 17);
    assert.equal(agent.handle(snmpRequest(TAG.GET, ['1.3.6.1.2.1.1.5.0'], { community: 'secret' })), null);
    assert.equal(agent.handle(Buffer.from('garbage')), null);
  });

  test('works over a real UDP socket', async () => {
    await agent.start();
    const client = dgram.createSocket('udp4');
    const reply = await new Promise<Buffer>((resolve) => {
      client.once('message', (m) => resolve(m));
      client.send(snmpRequest(TAG.GET, ['1.3.6.1.2.1.1.5.0']), agent.port, '127.0.0.1');
    });
    client.close();
    await agent.stop();
    assert.equal(parseResponse(reply).varbinds[0]!.value.toString(), 'sim-host');
  });
});

describe('mDNS / DNS-SD', () => {
  const printers = [makePrinter('Front desk', 9100), makePrinter('Kitchen', 9101)];
  const responder = new MdnsResponder({ hostname: 'sim-host', advertiseIp: '192.168.50.20', printers, httpPort: 8080, log: () => {} });
  before(() => {
    // Only exercise record building (no socket): set the address as start() would.
    (responder as unknown as { ip: string }).ip = '192.168.50.20';
  });
  after(() => {});

  test('name encoding / decoding with compression pointers', () => {
    const name = encodeName('a.b.local');
    assert.deepEqual([...name], [1, 97, 1, 98, 5, 108, 111, 99, 97, 108, 0]);
    const packet = Buffer.concat([name, Buffer.of(1, 99, 0xc0, 0)]); // "c" + pointer to offset 0
    assert.deepEqual(readName(packet, name.length), ['c.a.b.local', packet.length]);
  });

  test('PTR query for _pdl-datastream._tcp lists every printer with SRV, TXT and A', () => {
    const { answers, additionals } = responder.answer([{ name: SERVICE_TYPE, type: TYPE.PTR, unicastResponse: false }]);
    assert.equal(answers.length, 2);
    assert.deepEqual(answers.map((a) => readName(a.data, 0)[0]), [
      `Front desk.${SERVICE_TYPE}`,
      `Kitchen.${SERVICE_TYPE}`,
    ]);
    const srv = additionals.filter((r) => r.type === TYPE.SRV);
    assert.deepEqual(srv.map((r) => r.data.readUInt16BE(4)), [9100, 9101]);
    const a = additionals.find((r) => r.type === TYPE.A)!;
    assert.deepEqual([...a.data], [192, 168, 50, 20]);
    const txt = additionals.find((r) => r.type === TYPE.TXT)!.data.toString('latin1');
    assert.match(txt, /usb_MFG=ESC\/POS Simulator/);
    assert.match(txt, /ty=ESC\/POS Simulator Virtual Thermal Printer/);
  });

  test('service enumeration and host A record', () => {
    const meta = responder.answer([{ name: '_services._dns-sd._udp.local', type: TYPE.PTR, unicastResponse: false }]);
    assert.equal(readName(meta.answers[0]!.data, 0)[0], SERVICE_TYPE);
    const host = responder.answer([{ name: 'SIM-HOST.local', type: TYPE.A, unicastResponse: false }]);
    assert.equal(host.answers.length, 1);
    assert.equal(responder.answer([{ name: 'other.local', type: TYPE.A, unicastResponse: false }]).answers.length, 0);
  });

  test('query parsing reads the QU bit', () => {
    const q = Buffer.concat([Buffer.from([0, 7, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), encodeName(SERVICE_TYPE), Buffer.of(0, 12, 0x80, 1)]);
    const parsed = parseQuery(q);
    assert.equal(parsed.id, 7);
    assert.deepEqual(parsed.questions, [{ name: SERVICE_TYPE, type: 12, unicastResponse: true }]);
  });
});

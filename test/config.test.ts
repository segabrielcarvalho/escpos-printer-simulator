import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig, parsePrinterSpecs } from '../src/config.ts';

test('defaults: one 80 mm / 48 column printer on 9100, web on 8080', () => {
  const c = loadConfig({});
  assert.equal(c.httpPort, 8080);
  assert.equal(c.printers.length, 1);
  const p = c.printers[0]!;
  assert.deepEqual([p.id, p.port, p.paperWidthMm, p.columns, p.dotsWidth, p.codePage], ['receipt-printer', 9100, 80, 48, 576, 'cp437']);
  assert.equal(c.mdns.enabled, false);
  assert.equal(c.snmp.enabled, false);
});

test('single printer through PRINTER_* variables', () => {
  const p = loadConfig({ PRINTER_NAME: 'Bar', PRINTER_PORT: '9200', PAPER_WIDTH: '58', CODEPAGE: 'PC860' }).printers[0]!;
  assert.deepEqual([p.id, p.name, p.port, p.columns, p.dotsWidth, p.codePage], ['bar', 'Bar', 9200, 32, 384, 'cp860']);
});

test('42 columns on 80 mm paper', () => {
  const p = loadConfig({ COLUMNS: '42' }).printers[0]!;
  assert.deepEqual([p.columns, p.dotsWidth], [42, 504]);
});

test('compact PRINTERS syntax', () => {
  const c = loadConfig({ PRINTERS: 'caixa:9100:80:48:cp850, cozinha:9101:58:32:cp860' });
  assert.deepEqual(c.printers.map((p) => [p.id, p.port, p.paperWidthMm, p.columns, p.codePage]), [
    ['caixa', 9100, 80, 48, 'cp850'],
    ['cozinha', 9101, 58, 32, 'cp860'],
  ]);
});

test('JSON PRINTERS syntax with names and identity', () => {
  const c = loadConfig({ PRINTERS: '[{"id":"k1","name":"Kitchen 1","port":9105,"paperWidth":58,"model":"TM-X"}]' });
  const p = c.printers[0]!;
  assert.deepEqual([p.id, p.name, p.port, p.identity.model], ['k1', 'Kitchen 1', 9105, 'TM-X']);
});

test('ports default to consecutive numbers', () => {
  assert.deepEqual(parsePrinterSpecs('a,b').map((s) => s.port), [undefined, undefined]);
  assert.deepEqual(loadConfig({ PRINTERS: 'a,b,c' }).printers.map((p) => p.port), [9100, 9101, 9102]);
});

test('LAN_MODE turns on mDNS and SNMP unless overridden', () => {
  const c = loadConfig({ LAN_MODE: 'true', SNMP_ENABLED: 'false' });
  assert.equal(c.mdns.enabled, true);
  assert.equal(c.snmp.enabled, false);
});

test('invalid values are rejected with clear messages', () => {
  assert.throws(() => loadConfig({ CODEPAGE: 'klingon' }), /unknown code page/);
  assert.throws(() => loadConfig({ PRINTERS: 'a:9100,b:9100' }), /duplicate printer port/);
  assert.throws(() => loadConfig({ HTTP_PORT: 'abc' }), /HTTP_PORT/);
  assert.throws(() => loadConfig({ PAPER_WIDTH: '500' }), /paper width/);
});

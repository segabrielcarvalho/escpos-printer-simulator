import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asbStatus, dleEotStatus, gsIResponse, gsRStatus, type PrinterConditions } from '../src/printer/status.ts';

const ok: PrinterConditions = { coverOpen: false, paperOut: false, paperNearEnd: false, cutterError: false, drawerOpen: false };
const eot = (c: Partial<PrinterConditions>): number[] => [1, 2, 3, 4].map((n) => dleEotStatus(n, { ...ok, ...c })!);

test('DLE EOT 1-4 on a healthy printer: 0x12 everywhere', () => {
  assert.deepEqual(eot({}), [0x12, 0x12, 0x12, 0x12]);
});

test('DLE EOT with cover open: offline (n=1 bit 3) and cover open (n=2 bit 2)', () => {
  assert.deepEqual(eot({ coverOpen: true }), [0x1a, 0x16, 0x12, 0x12]);
});

test('DLE EOT with paper out: offline, paper-end stop (n=2 bit 5), roll sensor near-end + end (n=4)', () => {
  assert.deepEqual(eot({ paperOut: true }), [0x1a, 0x32, 0x12, 0x7e]);
});

test('DLE EOT with paper near end: still online, n=4 bits 2-3', () => {
  assert.deepEqual(eot({ paperNearEnd: true }), [0x12, 0x12, 0x12, 0x1e]);
});

test('DLE EOT with a cutter error: offline, error (n=2 bit 6), autocutter error (n=3 bit 3)', () => {
  assert.deepEqual(eot({ cutterError: true }), [0x1a, 0x52, 0x1a, 0x12]);
});

test('DLE EOT 1 reports the drawer sensor on bit 2', () => {
  assert.equal(dleEotStatus(1, { ...ok, drawerOpen: true }), 0x16);
});

test('DLE EOT with an invalid n gets no answer', () => {
  assert.equal(dleEotStatus(9, ok), null);
});

test('GS r 1 (paper sensor) and GS r 2 (drawer)', () => {
  assert.equal(gsRStatus(1, ok), 0x00);
  assert.equal(gsRStatus(1, { ...ok, paperNearEnd: true }), 0x03);
  assert.equal(gsRStatus(1, { ...ok, paperOut: true }), 0x0f);
  assert.equal(gsRStatus(2, { ...ok, drawerOpen: true }), 0x01);
  assert.equal(gsRStatus(7, ok), null);
});

test('ASB block reflects cover open and paper end', () => {
  assert.deepEqual([...asbStatus(ok)], [0x10, 0, 0, 0]);
  assert.deepEqual([...asbStatus({ ...ok, coverOpen: true, paperOut: true })], [0x38, 0, 0x0f, 0]);
});

test('GS I returns IDs and "_" + text + NUL blocks', () => {
  const id = { manufacturer: 'ACME', model: 'TP-80', serial: 'S1', firmware: 'F1' };
  assert.deepEqual([...gsIResponse(1, id)!], [0x20]);
  assert.equal(Buffer.from(gsIResponse(67, id)!).toString('latin1'), '_TP-80\0');
  assert.equal(gsIResponse(200, id), null);
});

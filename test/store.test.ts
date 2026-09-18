import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { decodeEscPos } from '../src/escpos/decoder.ts';
import type { CapturedJob } from '../src/printer/printer.ts';
import { JobStore } from '../src/store/job-store.ts';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const LAYOUT = { name: 'Test', paperWidthMm: 80, dotsWidth: 576, columns: 48, codePage: 'cp860' };
const OK = { coverOpen: false, paperOut: false, paperNearEnd: false, cutterError: false, drawerOpen: false };

function job(text: string, startedAt = new Date()): CapturedJob {
  const bytes = Buffer.from([0x1b, 0x74, 3, ...Buffer.from(text, 'latin1'), 0x84, 0x0a]); // ends with "ã" in CP860
  return {
    printerId: 'p1', source: 'tcp', remoteAddress: '127.0.0.1:1', startedAt, finishedAt: new Date(startedAt.getTime() + 5),
    bytes, endReason: 'closed', mode: 'online', conditions: OK, responses: 0,
    document: decodeEscPos(bytes, LAYOUT),
  };
}

function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'escpos-store-'));
  dirs.push(d);
  return d;
}

test('jobs are persisted and reloaded (newest first), documents re-decoded from raw bytes', () => {
  const dir = tmp();
  const a = new JobStore({ dataDir: dir, persist: true, maxJobs: 0, maxAgeHours: 0 });
  a.load();
  const m1 = a.add(job('first '), LAYOUT);
  const m2 = a.add(job('second '), LAYOUT);
  a.close();
  const b = new JobStore({ dataDir: dir, persist: true, maxJobs: 0, maxAgeHours: 0 });
  b.load();
  assert.deepEqual(b.list().map((j) => j.id), [m2.id, m1.id]);
  assert.equal(b.document(m1.id)!.text, 'first ã\n');
  assert.ok(b.raw(m2.id)!.equals(job('second ').bytes));
  b.close();
});

test('MAX_JOBS keeps only the newest jobs and deletes their files', () => {
  const dir = tmp();
  const s = new JobStore({ dataDir: dir, persist: true, maxJobs: 3, maxAgeHours: 0 });
  s.load();
  const ids = ['a', 'b', 'c', 'd', 'e'].map((t) => s.add(job(t), LAYOUT).id);
  assert.deepEqual(s.list().map((j) => j.id), ids.slice(2).reverse());
  assert.equal(readdirSync(path.join(dir, 'jobs')).length, 6);
  s.close();
});

test('MAX_JOB_AGE_HOURS removes old jobs', () => {
  const s = new JobStore({ dataDir: tmp(), persist: false, maxJobs: 0, maxAgeHours: 1 });
  s.load();
  s.add(job('old', new Date(Date.now() - 2 * 3_600_000)), LAYOUT);
  const fresh = s.add(job('fresh'), LAYOUT);
  s.prune();
  assert.deepEqual(s.list().map((j) => j.id), [fresh.id]);
});

test('search, filter, delete and clear', () => {
  const s = new JobStore({ dataDir: tmp(), persist: false, maxJobs: 0, maxAgeHours: 0 });
  s.load();
  const a = s.add(job('Pedido 42 '), LAYOUT);
  s.add({ ...job('Pedido 43 '), printerId: 'p2' }, LAYOUT);
  assert.deepEqual(s.list({ q: 'pedido 42' }).map((j) => j.id), [a.id]);
  assert.equal(s.list({ printerId: 'p2' }).length, 1);
  assert.equal(s.delete(a.id), true);
  assert.equal(s.get(a.id), undefined);
  assert.equal(s.clear('p2'), 1);
  assert.equal(s.count(), 0);
});

test('jobs received with the cover open or after a simulated reset are marked as not printed', () => {
  const s = new JobStore({ dataDir: tmp(), persist: false, maxJobs: 0, maxAgeHours: 0 });
  assert.equal(s.add({ ...job('x'), conditions: { ...OK, coverOpen: true } }, LAYOUT).printed, false);
  assert.equal(s.add({ ...job('y'), endReason: 'simulated-reset' }, LAYOUT).printed, false);
  assert.equal(s.add(job('z'), LAYOUT).printed, true);
});

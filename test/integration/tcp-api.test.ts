/**
 * End-to-end test: real TCP connections to the printer port and the HTTP API.
 *
 * By default it starts the simulator in-process on free ports. To run it
 * against an already running simulator (e.g. the Docker image), set:
 *
 *   SIM_HOST=127.0.0.1 SIM_TCP_PORT=9100 SIM_HTTP_PORT=8080 npm run test:integration
 *
 * The first printer of the target simulator is used; its state is reset to
 * "online" at the end.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startApp, type App } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';

const ESC = 0x1b;
const GS = 0x1d;
const DLE = 0x10;
const LF = 0x0a;

let app: App | null = null;
let dataDir = '';
let host = '127.0.0.1';
let tcpPort = 0;
let httpBase = '';
let printerId = '';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function api<T = unknown>(pathname: string, init: RequestInit = {}): Promise<{ status: number; body: T; raw: Buffer }> {
  const res = await fetch(`${httpBase}${pathname}`, init);
  const raw = Buffer.from(await res.arrayBuffer());
  const type = res.headers.get('content-type') ?? '';
  const body = (type.includes('json') ? JSON.parse(raw.toString('utf8')) : raw.toString('utf8')) as T;
  return { status: res.status, body, raw };
}

async function setState(patch: Record<string, unknown>): Promise<void> {
  const r = await api(`/api/printers/${printerId}/state`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

/** CP860 encoder for the handful of accented letters used in the test receipt. */
function cp860(s: string): number[] {
  const map: Record<string, number> = { ç: 0x87, ã: 0x84, õ: 0x94, é: 0x82, á: 0xa0, ú: 0xa3, ê: 0x88, Ç: 0x80, Ã: 0x8e, í: 0xa1, ó: 0xa2, â: 0x83 };
  return [...s].map((ch) => map[ch] ?? ch.charCodeAt(0));
}

function receipt(marker: string): Buffer {
  const qrData = [...Buffer.from(`https://example.com/order/${marker}`)];
  const n = qrData.length + 3;
  return Buffer.from([
    ESC, 0x40,
    ESC, 0x74, 3, // PC860
    ESC, 0x61, 1, GS, 0x21, 0x11, ...cp860('PADARIA SIMULAÇÃO'), LF, GS, 0x21, 0,
    ESC, 0x61, 0, ...cp860(`Pedido ${marker}`), LF,
    ESC, 0x45, 1, ...cp860('2x Pão de açúcar       R$ 9,00'), LF, ESC, 0x45, 0,
    ESC, 0x2d, 1, ...cp860('Observação: sem gelo'), LF, ESC, 0x2d, 0,
    GS, 0x42, 1, ...cp860(' TOTAL R$ 9,00 '), GS, 0x42, 0, LF,
    GS, 0x68, 60, GS, 0x48, 2, GS, 0x6b, 67, 12, ...Buffer.from('789123456789'),
    GS, 0x28, 0x6b, n & 0xff, n >> 8, 0x31, 0x50, 0x30, ...qrData,
    GS, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30,
    GS, 0x76, 0x30, 0, 2, 0, 2, 0, 0xff, 0x00, 0x00, 0xff,
    ESC, 0x64, 3,
    GS, 0x56, 66, 0,
    ESC, 0x70, 0, 25, 250,
  ]);
}

/** Opens a connection, optionally writes, collects everything the printer sends back. */
function talk(payload: Buffer | null, opts: { waitMs?: number; end?: boolean } = {}): Promise<{ received: Buffer; error: NodeJS.ErrnoException | null; closedByPeer: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let error: NodeJS.ErrnoException | null = null;
    let closedByPeer = false;
    let settled = false;
    const sock = net.createConnection({ host, port: tcpPort });
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve({ received: Buffer.concat(chunks), error, closedByPeer });
    };
    const timer = setTimeout(finish, opts.waitMs ?? 1500);
    sock.on('connect', () => {
      if (payload) {
        if (opts.end ?? true) sock.end(payload);
        else sock.write(payload);
      }
    });
    sock.on('data', (d) => chunks.push(d));
    sock.on('end', () => {
      closedByPeer = true;
    });
    sock.on('error', (e: NodeJS.ErrnoException) => {
      error = e;
      finish();
    });
    sock.on('close', () => finish());
  });
}

/** Sends status requests one at a time and reads one reply byte for each. */
async function queryStatus(requests: number[][]): Promise<number[]> {
  const sock = net.createConnection({ host, port: tcpPort });
  await new Promise<void>((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
  });
  const replies: number[] = [];
  for (const req of requests) {
    const byte = await new Promise<number>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no reply to ${Buffer.from(req).toString('hex')}`)), 2000);
      sock.once('data', (d) => {
        clearTimeout(t);
        resolve(d[0]!);
      });
      sock.write(Buffer.from(req));
    });
    replies.push(byte);
  }
  sock.destroy();
  return replies;
}

const EOT_ALL = [[DLE, 0x04, 1], [DLE, 0x04, 2], [DLE, 0x04, 3], [DLE, 0x04, 4]];
const HEALTHY = { mode: 'online', paperOut: false, coverOpen: false, paperNearEnd: false, cutterError: false, drawerOpen: false };

before(async () => {
  if (process.env['SIM_TCP_PORT']) {
    host = process.env['SIM_HOST'] ?? '127.0.0.1';
    tcpPort = Number(process.env['SIM_TCP_PORT']);
    httpBase = `http://${host}:${process.env['SIM_HTTP_PORT'] ?? '8080'}`;
    const printers = (await api<{ id: string; port: number }[]>('/api/printers')).body;
    printerId = (printers.find((p) => p.port === tcpPort) ?? printers[0]!).id;
  } else {
    dataDir = mkdtempSync(path.join(tmpdir(), 'escpos-sim-test-'));
    const config = loadConfig({
      HTTP_PORT: '0',
      BIND_HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      PRINTERS: 'test:0:80:48:cp437',
      DRAWER_OPEN_MS: '2000',
    });
    app = await startApp(config, () => {});
    tcpPort = app.printers[0]!.port;
    httpBase = `http://127.0.0.1:${app.httpPort}`;
    printerId = 'test';
  }
  await setState(HEALTHY);
});

after(async () => {
  if (httpBase) await setState(HEALTHY).catch(() => {});
  await app?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

interface JobSummary {
  id: string;
  printerId: string;
  bytes: number;
  endReason: string;
  printed: boolean;
  durationMs: number;
  text?: string;
  stats: { barcodes: number; qrCodes: number; images: number; cuts: number; drawerKicks: number; unsupported: number };
}

describe('printing over TCP port 9100', () => {
  test('a complete receipt is captured and available through the API', async () => {
    const marker = `T${Date.now()}`;
    const since = Date.now();
    const bytes = receipt(marker);
    const sent = await talk(bytes);
    assert.equal(sent.error, null);
    const waited = await api<JobSummary>(`/api/jobs/wait?printer=${printerId}&since=${since}&timeout=5000`);
    assert.equal(waited.status, 200);
    const job = waited.body;
    assert.equal(job.bytes, bytes.length);
    assert.equal(job.endReason, 'closed');
    assert.equal(job.printed, true);
    assert.deepEqual(
      [job.stats.barcodes, job.stats.qrCodes, job.stats.images, job.stats.cuts, job.stats.drawerKicks, job.stats.unsupported],
      [1, 1, 1, 1, 1, 0],
    );

    const text = (await api<string>(`/api/jobs/${job.id}/text`)).body;
    assert.match(text, /PADARIA SIMULAÇÃO/);
    assert.match(text, new RegExp(`Pedido ${marker}`));
    assert.match(text, /2x Pão de açúcar/);
    assert.match(text, /Observação: sem gelo/);
    assert.match(text, /\[BARCODE EAN13 7891234567895\]/);
    assert.match(text, new RegExp(`\\[QR https://example.com/order/${marker}\\]`));
    assert.match(text, /\[PARTIAL CUT\]/);

    const raw = await api(`/api/jobs/${job.id}/raw`);
    assert.ok(raw.raw.equals(bytes), 'raw download equals the bytes sent');

    const detail = (await api<{ document: { blocks: { type: string }[] } }>(`/api/jobs/${job.id}`)).body;
    assert.ok(detail.document.blocks.some((b) => b.type === 'qr'));
    const cmds = (await api<{ commands: { name: string }[] }>(`/api/jobs/${job.id}/commands`)).body;
    assert.ok(cmds.commands.some((c) => c.name === 'GS ( k'));
    const hex = (await api<string>(`/api/jobs/${job.id}/hex`)).body;
    assert.match(hex, /^00000000  1b 40 1b 74 03/);

    const search = (await api<JobSummary[]>(`/api/jobs?q=${encodeURIComponent(marker)}`)).body;
    assert.deepEqual(search.map((j) => j.id), [job.id]);
  });

  test('several simultaneous connections are separate jobs', async () => {
    const since = Date.now();
    const markers = ['A', 'B', 'C', 'D', 'E'].map((m) => `${m}${Date.now()}`);
    await Promise.all(markers.map((m) => talk(Buffer.from(`${m}\n`))));
    await sleep(200);
    const jobs = (await api<JobSummary[]>(`/api/jobs?printer=${printerId}&since=${since}`)).body;
    for (const m of markers) assert.ok(jobs.some((j) => j.bytes === m.length + 1), `job ${m} captured`);
  });

  test('a status-only connection does not create a job', async () => {
    const before = (await api<JobSummary[]>(`/api/jobs?printer=${printerId}`)).body.length;
    await queryStatus(EOT_ALL);
    await sleep(150);
    const afterCount = (await api<JobSummary[]>(`/api/jobs?printer=${printerId}`)).body.length;
    assert.equal(afterCount, before);
  });
});

describe('real-time status (DLE EOT / GS r)', () => {
  beforeEach(() => setState(HEALTHY));

  test('healthy printer answers 0x12 to DLE EOT 1-4 and 0x00 to GS r 1', async () => {
    assert.deepEqual(await queryStatus([...EOT_ALL, [GS, 0x72, 1]]), [0x12, 0x12, 0x12, 0x12, 0x00]);
  });

  test('paper out', async () => {
    await setState({ paperOut: true });
    assert.deepEqual(await queryStatus([...EOT_ALL, [GS, 0x72, 1]]), [0x1a, 0x32, 0x12, 0x7e, 0x0f]);
    await setState({ paperOut: false });
  });

  test('cover open', async () => {
    await setState({ coverOpen: true });
    assert.deepEqual(await queryStatus(EOT_ALL), [0x1a, 0x16, 0x12, 0x12]);
    await setState({ coverOpen: false });
  });

  test('paper near end', async () => {
    await setState({ paperNearEnd: true });
    assert.deepEqual(await queryStatus([...EOT_ALL, [GS, 0x72, 0x31]]), [0x12, 0x12, 0x12, 0x1e, 0x03]);
    await setState({ paperNearEnd: false });
  });

  test('cutter error', async () => {
    await setState({ cutterError: true });
    assert.deepEqual(await queryStatus(EOT_ALL), [0x1a, 0x52, 0x1a, 0x12]);
    await setState({ cutterError: false });
  });

  test('status is answered in the middle of a job and the job is marked as not printed', async () => {
    await setState({ paperOut: true });
    const since = Date.now();
    const r = await talk(Buffer.from([...Buffer.from('before\n'), DLE, 0x04, 4, ...Buffer.from('after\n')]));
    assert.deepEqual([...r.received], [0x7e]);
    await setState({ paperOut: false });
    const job = (await api<JobSummary>(`/api/jobs/wait?printer=${printerId}&since=${since}&timeout=3000`)).body;
    assert.equal(job.printed, false);
  });

  test('a drawer kick makes DLE EOT 1 / GS r 2 report the drawer as open', async () => {
    if (!app) return; // needs DRAWER_OPEN_MS > 0, guaranteed only in-process
    await talk(Buffer.from([ESC, 0x70, 0, 25, 250]));
    await sleep(100);
    assert.deepEqual(await queryStatus([[DLE, 0x04, 1], [GS, 0x72, 2]]), [0x16, 0x01]);
    await setState({ drawerOpen: false });
  });
});

describe('fault injection', () => {
  beforeEach(() => setState(HEALTHY));

  test('offline: the port refuses connections', async () => {
    await setState({ mode: 'offline' });
    const r = await talk(Buffer.from('x\n'));
    assert.equal(r.error?.code, 'ECONNREFUSED');
    await setState({ mode: 'online' });
    const ok = await talk(Buffer.from('back online\n'));
    assert.equal(ok.error, null);
  });

  test('hang: connection accepted but nothing is read or answered', async () => {
    await setState({ mode: 'hang' });
    const r = await talk(Buffer.from([DLE, 0x04, 1]), { waitMs: 800, end: false });
    assert.equal(r.error, null);
    assert.equal(r.closedByPeer, false, 'the printer keeps the connection open');
    assert.equal(r.received.length, 0, 'no status reply (client times out)');
    await setState({ mode: 'online' });
  });

  test('hang: large writes stall because the printer stops reading', async () => {
    await setState({ mode: 'hang' });
    const sock = net.createConnection({ host, port: tcpPort });
    await new Promise((r) => sock.once('connect', r));
    const chunk = Buffer.alloc(64 * 1024, 0x41);
    let written = 0;
    let blocked = false;
    for (let i = 0; i < 400 && !blocked; i++) {
      blocked = !sock.write(chunk);
      written += chunk.length;
    }
    assert.ok(blocked, `socket buffer filled after ${written} bytes`);
    sock.destroy();
    await setState({ mode: 'online' });
  });

  test('reset: the connection is reset after N bytes and the partial job is kept', async () => {
    await setState({ mode: 'reset', resetAfterBytes: 10 });
    const since = Date.now();
    const r = await talk(Buffer.from('0123456789ABCDEFGHIJ\n'), { end: false, waitMs: 2000 });
    assert.equal(r.error?.code, 'ECONNRESET');
    await setState({ mode: 'online' });
    const job = (await api<JobSummary>(`/api/jobs/wait?printer=${printerId}&since=${since}&timeout=3000`)).body;
    assert.equal(job.endReason, 'simulated-reset');
    assert.equal(job.bytes, 10);
    assert.equal(job.printed, false);
  });

  test('close: accepted and closed without reading', async () => {
    await setState({ mode: 'close' });
    const r = await talk(null, { waitMs: 1000 });
    assert.ok(r.closedByPeer || r.error, 'peer closed the connection');
    assert.equal(r.received.length, 0);
    await setState({ mode: 'online' });
  });

  test('slow: bytes are read at the configured rate', async () => {
    await setState({ mode: 'slow', bytesPerSecond: 200 });
    const since = Date.now();
    await talk(Buffer.from(`${'s'.repeat(99)}\n`), { waitMs: 3000 });
    const job = (await api<JobSummary>(`/api/jobs/wait?printer=${printerId}&since=${since}&timeout=3000`)).body;
    await setState({ mode: 'online' });
    assert.equal(job.bytes, 100);
    assert.ok(job.durationMs >= 400, `100 bytes at 200 B/s took ${job.durationMs} ms`);
  });

  test('invalid state changes are rejected', async () => {
    const r = await api(`/api/printers/${printerId}/state`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"mode":"exploded"}' });
    assert.equal(r.status, 400);
  });
});

describe('HTTP API', () => {
  test('health and printers', async () => {
    const h = (await api<{ status: string }>('/api/health')).body;
    assert.equal(h.status, 'ok');
    const printers = (await api<{ id: string; state: { mode: string }; statusBytes: { dleEot1: string } }[]>('/api/printers')).body;
    const p = printers.find((x) => x.id === printerId)!;
    assert.equal(p.state.mode, 'online');
    assert.equal(p.statusBytes.dleEot1, '12');
  });

  test('POST /print accepts raw bytes', async () => {
    const r = await api<JobSummary>(`/api/printers/${printerId}/print`, { method: 'POST', body: Buffer.from('via http\n') });
    assert.equal(r.status, 201);
    assert.equal((await api<string>(`/api/jobs/${r.body.id}/text`)).body, 'via http\n');
  });

  test('wait times out with 408', async () => {
    const r = await api(`/api/jobs/wait?printer=${printerId}&timeout=300`);
    assert.equal(r.status, 408);
  });

  test('wait resolves when the next job arrives', async () => {
    const pending = api<JobSummary>(`/api/jobs/wait?printer=${printerId}&timeout=5000`);
    await sleep(100);
    await talk(Buffer.from('next job\n'));
    const r = await pending;
    assert.equal(r.status, 200);
    assert.equal(r.body.bytes, 9);
  });

  test('delete one job, then clear the printer', async () => {
    const r = await api<JobSummary>(`/api/printers/${printerId}/print`, { method: 'POST', body: Buffer.from('to delete\n') });
    assert.equal((await api(`/api/jobs/${r.body.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await api(`/api/jobs/${r.body.id}`)).status, 404);
    if (!app) return; // do not wipe someone else's simulator
    const cleared = (await api<{ removed: number }>(`/api/jobs?printer=${printerId}`, { method: 'DELETE' })).body;
    assert.ok(cleared.removed > 0);
    assert.equal((await api<JobSummary[]>('/api/jobs')).body.length, 0);
  });

  test('unknown routes and printers give 404', async () => {
    assert.equal((await api('/api/nope')).status, 404);
    assert.equal((await api('/api/printers/nope')).status, 404);
  });
});

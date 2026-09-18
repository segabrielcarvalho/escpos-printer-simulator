/**
 * HTTP server: static web UI, JSON API and Server-Sent Events.
 * Built on node:http only.
 */
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { toHex } from '../escpos/decoder.ts';
import type { PrinterState, VirtualPrinter } from '../printer/printer.ts';
import type { JobMeta, JobStore } from '../store/job-store.ts';

const WEB_DIR = path.resolve(import.meta.dirname, '../../web');
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml' },
};

export interface HttpDeps {
  store: JobStore;
  printers: VirtualPrinter[];
  version: string;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const isBuffer = Buffer.isBuffer(body);
  const payload = isBuffer ? body : typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  const type = isBuffer ? 'application/octet-stream' : typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8';
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
  res.end(payload);
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, `body larger than ${limit} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req, 64 * 1024);
  if (body.length === 0) return {};
  try {
    const v = JSON.parse(body.toString('utf8')) as unknown;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'body must be a JSON object');
  }
}

function hexDump(bytes: Buffer): string {
  const lines: string[] = [];
  for (let off = 0; off < bytes.length; off += 16) {
    const row = bytes.subarray(off, off + 16);
    const hex = toHex(row, 16).padEnd(47, ' ');
    const ascii = Array.from(row, (b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${off.toString(16).padStart(8, '0')}  ${hex.slice(0, 23)} ${hex.slice(24)}  |${ascii}|`);
  }
  return lines.join('\n') + '\n';
}

export function createHttpServer(deps: HttpDeps): http.Server {
  const { store, printers } = deps;
  const byId = new Map(printers.map((p) => [p.config.id, p]));
  const clients = new Set<http.ServerResponse>();
  const staticCache = new Map<string, Buffer>();

  const broadcast = (event: string, data: unknown): void => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) c.write(frame);
  };
  const summary = (j: JobMeta): Omit<JobMeta, 'text'> => {
    const { text: _text, ...rest } = j;
    return rest;
  };
  store.on('created', (j: JobMeta) => broadcast('job', summary(j)));
  store.on('deleted', (d: unknown) => broadcast('job-deleted', d));
  store.on('cleared', (d: unknown) => broadcast('jobs-cleared', d));
  for (const p of printers) p.on('state', (info: unknown) => broadcast('printer', info));
  const heartbeat = setInterval(() => {
    for (const c of clients) c.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref();

  const printer = (id: string): VirtualPrinter => {
    const p = byId.get(id);
    if (!p) throw new HttpError(404, `printer "${id}" not found`);
    return p;
  };
  const job = (id: string): JobMeta => {
    const j = store.get(id);
    if (!j) throw new HttpError(404, `job "${id}" not found`);
    return j;
  };

  const waitForJob = (url: URL, res: http.ServerResponse, req: http.IncomingMessage): void => {
    const printerId = url.searchParams.get('printer') ?? undefined;
    if (printerId) printer(printerId);
    const timeout = Math.min(Math.max(Number(url.searchParams.get('timeout') ?? 30000) || 30000, 1), 300_000);
    const sinceParam = url.searchParams.get('since');
    const since = sinceParam === null ? undefined : /^\d+$/.test(sinceParam) ? Number(sinceParam) : Date.parse(sinceParam);
    if (since !== undefined && Number.isNaN(since)) throw new HttpError(400, 'since must be epoch milliseconds or an ISO date');
    if (since !== undefined) {
      const existing = store.list({ printerId, since });
      if (existing.length > 0) {
        send(res, 200, existing[existing.length - 1]); // oldest job after `since`
        return;
      }
    }
    const onJob = (j: JobMeta): void => {
      if (printerId && j.printerId !== printerId) return;
      cleanup();
      send(res, 200, j);
    };
    const timer = setTimeout(() => {
      cleanup();
      send(res, 408, { error: `no job received within ${timeout} ms` });
    }, timeout);
    const cleanup = (): void => {
      clearTimeout(timer);
      store.off('created', onJob);
      req.off('close', onClose);
    };
    const onClose = (): void => cleanup();
    store.on('created', onJob);
    req.on('close', onClose);
  };

  const handleApi = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> => {
    const method = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent); // drop "api"
    const [a, b, c] = parts;

    if (a === 'health' && method === 'GET') {
      send(res, 200, {
        status: 'ok',
        version: deps.version,
        jobs: store.count(),
        persistent: store.isPersistent,
        printers: printers.map((p) => ({ id: p.config.id, port: p.port, listening: p.info().listening })),
      });
      return;
    }

    if (a === 'events' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write(`retry: 2000\nevent: hello\ndata: ${JSON.stringify({ version: deps.version })}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (a === 'printers') {
      if (!b && method === 'GET') return send(res, 200, printers.map((p) => p.info()));
      const p = printer(b!);
      if (!c && method === 'GET') return send(res, 200, p.info());
      if (c === 'state' && method === 'GET') return send(res, 200, p.getState());
      if (c === 'state' && (method === 'PUT' || method === 'PATCH' || method === 'POST')) {
        const body = await readJson(req);
        try {
          await p.setState(body as Partial<PrinterState>);
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        return send(res, 200, p.info());
      }
      if (c === 'print' && method === 'POST') {
        const bytes = await readBody(req, 16 * 1024 * 1024);
        let created: JobMeta | undefined;
        const grab = (j: JobMeta): void => {
          created ??= j;
        };
        store.on('created', grab);
        try {
          p.ingest(bytes, `http:${req.socket.remoteAddress ?? '?'}`);
        } finally {
          store.off('created', grab);
        }
        return send(res, 201, created ? summary(created) : { ok: true });
      }
      if (c === 'jobs' && method === 'GET') {
        return send(res, 200, store.list({ printerId: p.config.id, q: url.searchParams.get('q') ?? undefined, limit: limitOf(url) }).map(summary));
      }
      if (c === 'jobs' && method === 'DELETE') return send(res, 200, { removed: store.clear(p.config.id) });
      throw new HttpError(404, 'not found');
    }

    if (a === 'jobs') {
      if (!b) {
        if (method === 'GET') {
          const sinceParam = url.searchParams.get('since');
          const since = sinceParam === null ? undefined : /^\d+$/.test(sinceParam) ? Number(sinceParam) : Date.parse(sinceParam);
          const list = store.list({
            printerId: url.searchParams.get('printer') ?? undefined,
            q: url.searchParams.get('q') ?? undefined,
            limit: limitOf(url),
            since: since !== undefined && !Number.isNaN(since) ? since : undefined,
          });
          return send(res, 200, list.map(summary));
        }
        if (method === 'DELETE') return send(res, 200, { removed: store.clear(url.searchParams.get('printer') ?? undefined) });
        throw new HttpError(405, 'method not allowed');
      }
      if (b === 'wait' && method === 'GET') return waitForJob(url, res, req);
      if (b === 'latest' && method === 'GET') {
        const latest = store.list({ printerId: url.searchParams.get('printer') ?? undefined, limit: 1 })[0];
        if (!latest) throw new HttpError(404, 'no jobs');
        return send(res, 200, latest);
      }
      const j = job(b);
      if (method === 'DELETE' && !c) {
        store.delete(j.id);
        return send(res, 200, { deleted: j.id });
      }
      if (method !== 'GET') throw new HttpError(405, 'method not allowed');
      if (!c) {
        const doc = url.searchParams.get('document') === 'false' ? undefined : store.document(j.id);
        return send(res, 200, doc ? { ...j, document: { ...doc, commands: undefined, text: undefined } } : j);
      }
      if (c === 'text') return send(res, 200, j.text);
      if (c === 'document') return send(res, 200, store.document(j.id) ?? null);
      if (c === 'commands') return send(res, 200, { commands: store.document(j.id)?.commands ?? [], truncated: store.document(j.id)?.commandsTruncated ?? false });
      const raw = store.raw(j.id);
      if (!raw) throw new HttpError(410, 'raw bytes are no longer available');
      if (c === 'raw') {
        return send(res, 200, raw, { 'content-disposition': `attachment; filename="job-${j.id}.bin"` });
      }
      if (c === 'hex') return send(res, 200, hexDump(raw));
      throw new HttpError(404, 'not found');
    }

    throw new HttpError(404, 'not found');
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const done = (err: unknown): void => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) send(res, err.status, { error: err.message });
      else {
        console.error('[http]', err);
        send(res, 500, { error: 'internal error' });
      }
    };
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      handleApi(req, res, url).catch(done);
      return;
    }
    const asset = STATIC[url.pathname];
    if (asset && (req.method === 'GET' || req.method === 'HEAD')) {
      let body = staticCache.get(asset.file);
      if (!body) {
        body = readFileSync(path.join(WEB_DIR, asset.file));
        if (process.env['NODE_ENV'] === 'production') staticCache.set(asset.file, body);
      }
      res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    send(res, 404, { error: 'not found' });
  });
  server.on('close', () => {
    clearInterval(heartbeat);
    for (const c of clients) c.end();
  });
  return server;
}

function limitOf(url: URL): number | undefined {
  const v = url.searchParams.get('limit');
  if (v === null) return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Job storage: raw bytes plus a small JSON metadata file per job, kept under
 * DATA_DIR/jobs. Documents are re-decoded from the raw bytes on demand (with a
 * small cache), so improvements to the decoder apply to old jobs too.
 */
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, renameSync, accessSync, constants } from 'node:fs';
import path from 'node:path';
import { decodeEscPos } from '../escpos/decoder.ts';
import type { RenderedDocument } from '../escpos/model.ts';
import type { CapturedJob, ConnectionMode, JobEndReason } from '../printer/printer.ts';
import type { PrinterConditions } from '../printer/status.ts';

export interface JobMeta {
  id: string;
  printerId: string;
  printerName: string;
  source: 'tcp' | 'http';
  remoteAddress: string;
  receivedAt: string;
  finishedAt: string;
  durationMs: number;
  bytes: number;
  endReason: JobEndReason;
  /** Connection mode of the printer when the job ended. */
  mode: ConnectionMode;
  conditions: PrinterConditions;
  /** False when a real printer in that state would not have printed (cover open, no paper, cutter error). */
  printed: boolean;
  /** Status bytes returned to the client during the job. */
  responseBytes: number;
  paperWidthMm: number;
  dotsWidth: number;
  columns: number;
  codePage: string;
  preview: string;
  text: string;
  stats: RenderedDocument['stats'];
}

export interface StoreOptions {
  dataDir: string;
  persist: boolean;
  maxJobs: number;
  maxAgeHours: number;
}

export interface JobQuery {
  printerId?: string;
  q?: string;
  limit?: number;
  since?: number;
}

export interface PrinterLayout {
  name: string;
  paperWidthMm: number;
  dotsWidth: number;
  columns: number;
  codePage: string;
}

let lastIdTime = 0;

function newId(): string {
  // Lexicographically sortable by time: 11 base-36 chars of a strictly increasing
  // millisecond clock + 6 random hex chars. Two jobs never share the time part,
  // so the order survives a reload even for jobs received in the same millisecond.
  const t = Math.max(Date.now(), lastIdTime + 1);
  lastIdTime = t;
  return `${t.toString(36).padStart(11, '0')}-${randomBytes(3).toString('hex')}`;
}

function previewOf(text: string): string {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('['))
    .slice(0, 3)
    .join(' · ')
    .slice(0, 160);
}

export class JobStore extends EventEmitter {
  private readonly opts: StoreOptions;
  private readonly dir: string;
  private persistent: boolean;
  /** Newest first. */
  private jobs: JobMeta[] = [];
  private readonly memBytes = new Map<string, Buffer>();
  private readonly docCache = new Map<string, RenderedDocument>();
  private pruneTimer: NodeJS.Timeout | null = null;

  constructor(opts: StoreOptions) {
    super();
    this.opts = opts;
    this.dir = path.join(opts.dataDir, 'jobs');
    this.persistent = opts.persist;
  }

  get isPersistent(): boolean {
    return this.persistent;
  }

  load(): void {
    if (!this.persistent) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      accessSync(this.dir, constants.W_OK);
    } catch (err) {
      console.warn(`[store] ${this.dir} is not writable (${(err as Error).message}); keeping jobs in memory only`);
      this.persistent = false;
      return;
    }
    const metas: JobMeta[] = [];
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        metas.push(JSON.parse(readFileSync(path.join(this.dir, file), 'utf8')) as JobMeta);
      } catch {
        console.warn(`[store] ignoring unreadable ${file}`);
      }
    }
    metas.sort((a, b) => (a.id < b.id ? 1 : -1));
    this.jobs = metas;
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), 60_000);
    this.pruneTimer.unref();
  }

  close(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
  }

  add(job: CapturedJob, printer: PrinterLayout): JobMeta {
    const id = newId();
    const doc = job.document;
    const c = job.conditions;
    const meta: JobMeta = {
      id,
      printerId: job.printerId,
      printerName: printer.name,
      source: job.source,
      remoteAddress: job.remoteAddress,
      receivedAt: job.startedAt.toISOString(),
      finishedAt: job.finishedAt.toISOString(),
      durationMs: job.finishedAt.getTime() - job.startedAt.getTime(),
      bytes: job.bytes.length,
      endReason: job.endReason,
      mode: job.mode,
      conditions: c,
      printed: !(c.coverOpen || c.paperOut || c.cutterError) && job.endReason !== 'simulated-reset' && job.endReason !== 'client-reset',
      responseBytes: job.responses,
      paperWidthMm: printer.paperWidthMm,
      dotsWidth: printer.dotsWidth,
      columns: printer.columns,
      codePage: printer.codePage,
      preview: previewOf(doc.text),
      text: doc.text,
      stats: doc.stats,
    };
    if (this.persistent) {
      try {
        writeFileSync(path.join(this.dir, `${id}.bin`), job.bytes);
        const tmp = path.join(this.dir, `${id}.json.tmp`);
        writeFileSync(tmp, JSON.stringify(meta));
        renameSync(tmp, path.join(this.dir, `${id}.json`));
      } catch (err) {
        console.warn(`[store] could not persist job ${id}: ${(err as Error).message}`);
        this.memBytes.set(id, job.bytes);
      }
    } else {
      this.memBytes.set(id, job.bytes);
    }
    this.jobs.unshift(meta);
    this.cacheDoc(id, doc);
    this.emit('created', meta);
    this.prune();
    return meta;
  }

  list(query: JobQuery = {}): JobMeta[] {
    const q = query.q?.trim().toLowerCase();
    const out: JobMeta[] = [];
    const limit = query.limit ?? Number.MAX_SAFE_INTEGER;
    for (const j of this.jobs) {
      if (query.printerId && j.printerId !== query.printerId) continue;
      if (query.since !== undefined && Date.parse(j.finishedAt) < query.since) continue;
      if (q && !j.text.toLowerCase().includes(q) && !j.id.includes(q)) continue;
      out.push(j);
      if (out.length >= limit) break;
    }
    return out;
  }

  get(id: string): JobMeta | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  raw(id: string): Buffer | undefined {
    const mem = this.memBytes.get(id);
    if (mem) return mem;
    if (!this.persistent || !this.get(id)) return undefined;
    try {
      return readFileSync(path.join(this.dir, `${id}.bin`));
    } catch {
      return undefined;
    }
  }

  document(id: string): RenderedDocument | undefined {
    const cached = this.docCache.get(id);
    if (cached) return cached;
    const meta = this.get(id);
    const bytes = this.raw(id);
    if (!meta || !bytes) return undefined;
    const doc = decodeEscPos(bytes, {
      paperWidthMm: meta.paperWidthMm,
      dotsWidth: meta.dotsWidth,
      columns: meta.columns,
      codePage: meta.codePage,
    });
    this.cacheDoc(id, doc);
    return doc;
  }

  delete(id: string): boolean {
    const idx = this.jobs.findIndex((j) => j.id === id);
    if (idx < 0) return false;
    this.jobs.splice(idx, 1);
    this.removeFiles(id);
    this.emit('deleted', { id });
    return true;
  }

  clear(printerId?: string): number {
    const keep: JobMeta[] = [];
    let removed = 0;
    for (const j of this.jobs) {
      if (printerId && j.printerId !== printerId) {
        keep.push(j);
        continue;
      }
      this.removeFiles(j.id);
      removed++;
    }
    this.jobs = keep;
    this.emit('cleared', { printerId: printerId ?? null, removed });
    return removed;
  }

  count(): number {
    return this.jobs.length;
  }

  private removeFiles(id: string): void {
    this.memBytes.delete(id);
    this.docCache.delete(id);
    if (!this.persistent) return;
    for (const ext of ['.bin', '.json']) {
      rmSync(path.join(this.dir, `${id}${ext}`), { force: true });
    }
  }

  private cacheDoc(id: string, doc: RenderedDocument): void {
    this.docCache.delete(id);
    this.docCache.set(id, doc);
    while (this.docCache.size > 50) {
      const oldest = this.docCache.keys().next().value;
      if (oldest === undefined) break;
      this.docCache.delete(oldest);
    }
  }

  /** Applies MAX_JOBS and MAX_JOB_AGE_HOURS. */
  prune(): void {
    const removed: string[] = [];
    if (this.opts.maxAgeHours > 0) {
      const cutoff = Date.now() - this.opts.maxAgeHours * 3_600_000;
      while (this.jobs.length > 0 && Date.parse(this.jobs[this.jobs.length - 1]!.receivedAt) < cutoff) {
        removed.push(this.jobs.pop()!.id);
      }
    }
    if (this.opts.maxJobs > 0) {
      while (this.jobs.length > this.opts.maxJobs) removed.push(this.jobs.pop()!.id);
    }
    for (const id of removed) {
      this.removeFiles(id);
      this.emit('deleted', { id });
    }
  }
}

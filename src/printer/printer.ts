/**
 * A virtual network printer: a raw TCP ("JetDirect", port 9100) server where
 * every connection is one print job. Supports fault injection so clients can
 * test their error handling.
 */
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { EscPosDecoder, type HostRequest } from '../escpos/decoder.ts';
import type { RenderedDocument } from '../escpos/model.ts';
import {
  asbStatus,
  dleEotStatus,
  gsIResponse,
  gsRStatus,
  isOfflineByCondition,
  type PrinterConditions,
  type PrinterIdentity,
} from './status.ts';

export const CONNECTION_MODES = ['online', 'offline', 'hang', 'reset', 'close', 'slow'] as const;
export type ConnectionMode = (typeof CONNECTION_MODES)[number];

export interface PrinterConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  paperWidthMm: number;
  dotsWidth: number;
  columns: number;
  codePage: string;
  identity: PrinterIdentity;
}

export interface PrinterState extends PrinterConditions {
  mode: ConnectionMode;
  /** reset mode: bytes read before the connection is reset (0 = reset right after accept). */
  resetAfterBytes: number;
  /** slow mode: read throughput in bytes per second. */
  bytesPerSecond: number;
}

export interface PrinterRuntimeOptions {
  /** Drawer reports "open" for this long after a kick pulse (0 = never). */
  drawerOpenMs: number;
  /** Finalise a job after this much idle time on a still-open connection (0 = only on close). */
  idleTimeoutMs: number;
  /** Maximum size of a single job. */
  maxJobBytes: number;
}

export type JobEndReason = 'closed' | 'client-reset' | 'simulated-reset' | 'idle-timeout' | 'size-limit' | 'shutdown';

export interface CapturedJob {
  printerId: string;
  source: 'tcp' | 'http';
  remoteAddress: string;
  startedAt: Date;
  finishedAt: Date;
  bytes: Buffer;
  endReason: JobEndReason;
  mode: ConnectionMode;
  conditions: PrinterConditions;
  document: RenderedDocument;
  /** Status bytes sent back to the client during the job. */
  responses: number;
}

export interface PrinterStats {
  connections: number;
  activeConnections: number;
  jobs: number;
  statusOnlyConnections: number;
  refusedOrDropped: number;
  bytesReceived: number;
  statusResponses: number;
  lastConnectionAt: string | null;
}

export interface PrinterInfo {
  id: string;
  name: string;
  port: number;
  paperWidthMm: number;
  dotsWidth: number;
  columns: number;
  codePage: string;
  identity: PrinterIdentity;
  listening: boolean;
  state: PrinterState;
  stats: PrinterStats;
  /** What the printer would answer right now to the status requests (hex). */
  statusBytes: { dleEot1: string; dleEot2: string; dleEot3: string; dleEot4: string; gsR1: string; gsR2: string };
}

const hex2 = (v: number | null): string => (v === null ? '--' : v.toString(16).padStart(2, '0'));

interface Session {
  socket: net.Socket;
  remote: string;
  decoder: EscPosDecoder;
  chunks: Buffer[];
  size: number;
  startedAt: Date;
  responses: number;
  asb: boolean;
  idleTimer: NodeJS.Timeout | null;
  queue: Buffer[];
  pumping: boolean;
  totalRead: number;
  /** The client finished sending while slow-mode data was still queued. */
  ended: boolean;
  endReason: JobEndReason;
}

export function defaultState(): PrinterState {
  return {
    mode: 'online',
    resetAfterBytes: 64,
    bytesPerSecond: 256,
    coverOpen: false,
    paperOut: false,
    paperNearEnd: false,
    cutterError: false,
    drawerOpen: false,
  };
}

export class VirtualPrinter extends EventEmitter {
  readonly config: PrinterConfig;
  private readonly runtime: PrinterRuntimeOptions;
  private state: PrinterState = defaultState();
  private server: net.Server | null = null;
  private readonly sessions = new Set<Session>();
  private readonly held = new Set<net.Socket>();
  private drawerTimer: NodeJS.Timeout | null = null;
  private boundPort: number;
  private readonly stats: PrinterStats = {
    connections: 0,
    activeConnections: 0,
    jobs: 0,
    statusOnlyConnections: 0,
    refusedOrDropped: 0,
    bytesReceived: 0,
    statusResponses: 0,
    lastConnectionAt: null,
  };

  constructor(config: PrinterConfig, runtime: PrinterRuntimeOptions) {
    super();
    this.config = config;
    this.runtime = runtime;
    this.boundPort = config.port;
  }

  get port(): number {
    return this.boundPort;
  }

  info(): PrinterInfo {
    const { id, name, paperWidthMm, dotsWidth, columns, codePage, identity } = this.config;
    return {
      id, name, port: this.boundPort, paperWidthMm, dotsWidth, columns, codePage, identity,
      listening: this.server !== null,
      state: { ...this.state },
      stats: { ...this.stats, activeConnections: this.sessions.size + this.held.size },
      statusBytes: (() => {
        const c = this.conditions();
        return {
          dleEot1: hex2(dleEotStatus(1, c)),
          dleEot2: hex2(dleEotStatus(2, c)),
          dleEot3: hex2(dleEotStatus(3, c)),
          dleEot4: hex2(dleEotStatus(4, c)),
          gsR1: hex2(gsRStatus(1, c)),
          gsR2: hex2(gsRStatus(2, c)),
        };
      })(),
    };
  }

  getState(): PrinterState {
    return { ...this.state };
  }

  async start(): Promise<void> {
    if (this.state.mode !== 'offline') await this.listen();
  }

  async stop(): Promise<void> {
    for (const s of this.sessions) this.finalize(s, 'shutdown');
    for (const sock of this.held) sock.destroy();
    this.held.clear();
    if (this.drawerTimer) clearTimeout(this.drawerTimer);
    await this.unlisten();
  }

  async setState(patch: Partial<PrinterState>): Promise<PrinterState> {
    const prev = this.state;
    const next: PrinterState = { ...prev };
    if (patch.mode !== undefined) {
      if (!CONNECTION_MODES.includes(patch.mode)) throw new Error(`invalid mode "${patch.mode}"; expected one of ${CONNECTION_MODES.join(', ')}`);
      next.mode = patch.mode;
    }
    for (const key of ['coverOpen', 'paperOut', 'paperNearEnd', 'cutterError', 'drawerOpen'] as const) {
      if (patch[key] !== undefined) {
        if (typeof patch[key] !== 'boolean') throw new Error(`${key} must be a boolean`);
        next[key] = patch[key];
      }
    }
    if (patch.resetAfterBytes !== undefined) {
      const v = Number(patch.resetAfterBytes);
      if (!Number.isInteger(v) || v < 0) throw new Error('resetAfterBytes must be an integer >= 0');
      next.resetAfterBytes = v;
    }
    if (patch.bytesPerSecond !== undefined) {
      const v = Number(patch.bytesPerSecond);
      if (!Number.isInteger(v) || v < 1) throw new Error('bytesPerSecond must be an integer >= 1');
      next.bytesPerSecond = v;
    }
    this.state = next;

    if (prev.mode !== next.mode) {
      if (prev.mode === 'hang') {
        for (const sock of this.held) sock.destroy();
        this.held.clear();
      }
      if (next.mode === 'offline') await this.unlisten();
      else if (!this.server) await this.listen();
    }
    if (patch.drawerOpen === false && this.drawerTimer) {
      clearTimeout(this.drawerTimer);
      this.drawerTimer = null;
    }
    this.sendAsbToAll(prev);
    this.emit('state', this.info());
    return { ...this.state };
  }

  /** Feeds a complete job received through the HTTP API (no status responses). */
  ingest(bytes: Buffer, remoteAddress: string): CapturedJob {
    const startedAt = new Date();
    const decoder = this.newDecoder(null);
    // HTTP jobs get no responses, but drawer kicks still update the drawer sensor.
    decoder.feed(bytes);
    const job: CapturedJob = {
      printerId: this.config.id, source: 'http', remoteAddress, startedAt, finishedAt: new Date(), bytes,
      endReason: 'closed', mode: this.state.mode, conditions: this.conditions(), document: decoder.finish(), responses: 0,
    };
    this.stats.jobs++;
    this.stats.bytesReceived += bytes.length;
    this.emit('job', job);
    return job;
  }

  // ------------------------------------------------------------------ server

  private listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: false, pauseOnConnect: true }, (sock) => this.accept(sock));
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen({ port: this.boundPort, host: this.config.host }, () => {
        server.off('error', onError);
        server.on('error', (err) => this.emit('error', err));
        const addr = server.address();
        if (addr && typeof addr === 'object') this.boundPort = addr.port;
        this.server = server;
        this.emit('state', this.info());
        resolve();
      });
    });
  }

  private unlisten(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  private conditions(): PrinterConditions {
    const { coverOpen, paperOut, paperNearEnd, cutterError, drawerOpen } = this.state;
    return { coverOpen, paperOut, paperNearEnd, cutterError, drawerOpen };
  }

  private accept(socket: net.Socket): void {
    this.stats.connections++;
    this.stats.lastConnectionAt = new Date().toISOString();
    socket.setNoDelay(true);
    socket.on('error', () => {
      /* client resets are reported through 'close' */
    });
    const mode = this.state.mode;

    if (mode === 'close') {
      this.stats.refusedOrDropped++;
      socket.destroy();
      return;
    }
    if (mode === 'hang') {
      // Accept the connection but never read or answer: the client's writes
      // eventually block and its status queries time out.
      this.stats.refusedOrDropped++;
      this.held.add(socket);
      socket.on('close', () => this.held.delete(socket));
      this.emit('state', this.info());
      return;
    }
    if (mode === 'reset' && this.state.resetAfterBytes === 0) {
      this.stats.refusedOrDropped++;
      socket.resetAndDestroy();
      return;
    }

    const session: Session = {
      socket,
      remote: `${socket.remoteAddress ?? '?'}:${socket.remotePort ?? '?'}`,
      decoder: null as unknown as EscPosDecoder,
      chunks: [],
      size: 0,
      startedAt: new Date(),
      responses: 0,
      asb: false,
      idleTimer: null,
      queue: [],
      pumping: false,
      totalRead: 0,
      ended: false,
      endReason: 'closed',
    };
    session.decoder = this.newDecoder(session);
    this.sessions.add(session);
    this.emit('state', this.info());

    socket.on('data', (chunk: Buffer) => this.onData(session, chunk));
    socket.on('end', () => {
      if (session.queue.length === 0) this.finalize(session, 'closed');
      else session.ended = true;
    });
    socket.on('close', (hadError) => {
      if (!this.sessions.has(session)) return;
      const reason: JobEndReason = hadError ? 'client-reset' : 'closed';
      if (session.queue.length > 0) {
        // slow mode: keep "printing" what was already received, then finalise
        session.ended = true;
        session.endReason = reason;
        return;
      }
      this.finalize(session, reason);
    });
    socket.resume();
  }

  private newDecoder(session: Session | null): EscPosDecoder {
    return new EscPosDecoder(
      {
        paperWidthMm: this.config.paperWidthMm,
        dotsWidth: this.config.dotsWidth,
        columns: this.config.columns,
        codePage: this.config.codePage,
      },
      session ? (req) => this.onHostRequest(session, req) : undefined,
    );
  }

  private onData(session: Session, chunk: Buffer): void {
    if (this.state.mode === 'slow') {
      session.queue.push(chunk);
      session.socket.pause();
      if (!session.pumping) this.pump(session);
      return;
    }
    this.consume(session, chunk);
  }

  /** Slow mode: hands bytes to the decoder at the configured rate, applying TCP back-pressure. */
  private pump(session: Session): void {
    session.pumping = true;
    const tickMs = 100;
    const tick = (): void => {
      if (!this.sessions.has(session)) return;
      const budgetBytes = Math.max(1, Math.round((this.state.bytesPerSecond * tickMs) / 1000));
      let budget = this.state.mode === 'slow' ? budgetBytes : Number.MAX_SAFE_INTEGER;
      while (budget > 0 && session.queue.length > 0) {
        const head = session.queue[0]!;
        if (head.length <= budget) {
          session.queue.shift();
          budget -= head.length;
          this.consume(session, head);
        } else {
          session.queue[0] = head.subarray(budget);
          this.consume(session, head.subarray(0, budget));
          budget = 0;
        }
        if (!this.sessions.has(session)) return;
      }
      if (session.queue.length > 0) {
        setTimeout(tick, tickMs);
        return;
      }
      session.pumping = false;
      if (session.ended) this.finalize(session, session.endReason);
      else session.socket.resume();
    };
    setTimeout(tick, tickMs);
  }

  private consume(session: Session, chunk: Buffer): void {
    if (this.state.mode === 'reset') {
      const remaining = this.state.resetAfterBytes - session.totalRead;
      if (chunk.length >= remaining) {
        const part = chunk.subarray(0, Math.max(0, remaining));
        this.append(session, part);
        this.finalize(session, 'simulated-reset');
        session.socket.resetAndDestroy();
        return;
      }
    }
    this.append(session, chunk);
    if (session.size >= this.runtime.maxJobBytes) {
      this.finalize(session, 'size-limit');
      session.socket.destroy();
      return;
    }
    this.armIdleTimer(session);
  }

  private append(session: Session, chunk: Buffer): void {
    if (chunk.length === 0) return;
    session.totalRead += chunk.length;
    session.size += chunk.length;
    this.stats.bytesReceived += chunk.length;
    session.chunks.push(Buffer.from(chunk));
    session.decoder.feed(chunk);
  }

  private armIdleTimer(session: Session): void {
    if (this.runtime.idleTimeoutMs <= 0) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (!this.sessions.has(session) || session.size === 0) return;
      // Emit what we have and keep the connection open for the next job.
      this.emitJob(session, 'idle-timeout');
      session.chunks = [];
      session.size = 0;
      session.responses = 0;
      session.startedAt = new Date();
      session.decoder = this.newDecoder(session);
    }, this.runtime.idleTimeoutMs);
  }

  private finalize(session: Session, reason: JobEndReason): void {
    if (!this.sessions.delete(session)) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    this.emitJob(session, reason);
    this.emit('state', this.info());
  }

  private emitJob(session: Session, reason: JobEndReason): void {
    const document = session.decoder.finish();
    const bytes = Buffer.concat(session.chunks);
    const hasOutput = document.blocks.length > 0 || document.stats.unsupported > 0;
    if (!hasOutput && reason !== 'simulated-reset') {
      if (bytes.length > 0 || document.stats.statusRequests > 0) this.stats.statusOnlyConnections++;
      this.emit('status-only', { printerId: this.config.id, bytes, document });
      return;
    }
    this.stats.jobs++;
    const job: CapturedJob = {
      printerId: this.config.id,
      source: 'tcp',
      remoteAddress: session.remote,
      startedAt: session.startedAt,
      finishedAt: new Date(),
      bytes,
      endReason: reason,
      mode: this.state.mode,
      conditions: this.conditions(),
      document,
      responses: session.responses,
    };
    this.emit('job', job);
  }

  // ------------------------------------------------------------------ status

  private reply(session: Session, bytes: Uint8Array): void {
    if (session.socket.destroyed || !session.socket.writable) return;
    session.socket.write(bytes);
    session.responses += bytes.length;
    this.stats.statusResponses++;
  }

  private onHostRequest(session: Session, req: HostRequest): void {
    const c = this.conditions();
    switch (req.kind) {
      case 'DLE EOT': {
        const v = dleEotStatus(req.n, c);
        if (v !== null) this.reply(session, Uint8Array.of(v));
        break;
      }
      case 'GS r': {
        const v = gsRStatus(req.n, c);
        if (v !== null) this.reply(session, Uint8Array.of(v));
        break;
      }
      case 'GS I': {
        const v = gsIResponse(req.n, this.config.identity);
        if (v) this.reply(session, v);
        break;
      }
      case 'GS a':
        session.asb = req.n !== 0;
        if (session.asb) this.reply(session, asbStatus(c));
        break;
      case 'ESC @':
        session.asb = false;
        break;
      case 'drawer':
        this.kickDrawer();
        break;
      case 'DLE ENQ':
        break;
    }
  }

  /** Called for every drawer pulse so status bytes report the drawer as open for a while. */
  kickDrawer(): void {
    if (this.runtime.drawerOpenMs <= 0) return;
    const prev = this.getState();
    this.state.drawerOpen = true;
    if (this.drawerTimer) clearTimeout(this.drawerTimer);
    this.drawerTimer = setTimeout(() => {
      const before = this.getState();
      this.state.drawerOpen = false;
      this.drawerTimer = null;
      this.sendAsbToAll(before);
      this.emit('state', this.info());
    }, this.runtime.drawerOpenMs);
    this.sendAsbToAll(prev);
    this.emit('state', this.info());
  }

  private sendAsbToAll(prev: PrinterState): void {
    const changed =
      prev.coverOpen !== this.state.coverOpen ||
      prev.paperOut !== this.state.paperOut ||
      prev.paperNearEnd !== this.state.paperNearEnd ||
      prev.cutterError !== this.state.cutterError ||
      prev.drawerOpen !== this.state.drawerOpen;
    if (!changed) return;
    const bytes = asbStatus(this.conditions());
    for (const s of this.sessions) if (s.asb) this.reply(s, bytes);
  }

  /** True when a real printer in this state would not have printed the job. */
  static wouldNotPrint(c: PrinterConditions): boolean {
    return isOfflineByCondition(c);
  }
}

/**
 * Wires printers, job store, HTTP server and the optional discovery services together.
 */
import { readFileSync } from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import type { AppConfig } from './config.ts';
import { createHttpServer } from './http/server.ts';
import { MdnsResponder } from './discovery/mdns.ts';
import { SnmpAgent } from './discovery/snmp.ts';
import { VirtualPrinter, type CapturedJob } from './printer/printer.ts';
import { JobStore } from './store/job-store.ts';

export const VERSION: string = (
  JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8')) as { version: string }
).version;

export interface App {
  config: AppConfig;
  store: JobStore;
  printers: VirtualPrinter[];
  http: http.Server;
  /** Actual HTTP port (useful when HTTP_PORT=0). */
  httpPort: number;
  mdns: MdnsResponder | null;
  snmp: SnmpAgent | null;
  stop(): Promise<void>;
}

export async function startApp(config: AppConfig, log: (msg: string) => void = console.log): Promise<App> {
  const store = new JobStore({
    dataDir: config.dataDir,
    persist: config.persist,
    maxJobs: config.maxJobs,
    maxAgeHours: config.maxJobAgeHours,
  });
  store.load();

  const printers = config.printers.map(
    (pc) =>
      new VirtualPrinter(pc, {
        drawerOpenMs: config.drawerOpenMs,
        idleTimeoutMs: config.jobIdleTimeoutMs,
        maxJobBytes: config.maxJobBytes,
      }),
  );
  for (const p of printers) {
    p.on('job', (job: CapturedJob) => {
      const meta = store.add(job, p.config);
      log(`[${p.config.id}] job ${meta.id}: ${meta.bytes} bytes from ${meta.remoteAddress} (${meta.endReason})`);
    });
    p.on('error', (err: Error) => log(`[${p.config.id}] server error: ${err.message}`));
    await p.start();
    log(`[${p.config.id}] "${p.config.name}" listening on tcp/${p.port} (${p.config.paperWidthMm} mm, ${p.config.columns} columns, ${p.config.codePage})`);
  }

  const server = createHttpServer({ store, printers, version: VERSION });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.httpPort, config.httpHost, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const httpPort = addr && typeof addr === 'object' ? addr.port : config.httpPort;
  log(`[http] web UI and API on http://${config.httpHost === '0.0.0.0' ? 'localhost' : config.httpHost}:${httpPort}`);

  let mdns: MdnsResponder | null = null;
  if (config.mdns.enabled) {
    mdns = new MdnsResponder({ hostname: config.mdns.hostname, advertiseIp: config.mdns.advertiseIp, printers, httpPort, log });
    try {
      await mdns.start();
    } catch (err) {
      log(`[mdns] disabled: ${(err as Error).message}`);
      mdns = null;
    }
  }
  let snmp: SnmpAgent | null = null;
  if (config.snmp.enabled) {
    snmp = new SnmpAgent({ ...config.snmp, printers, hostname: config.mdns.hostname, version: VERSION, log });
    try {
      await snmp.start();
    } catch (err) {
      log(`[snmp] disabled: ${(err as Error).message}`);
      snmp = null;
    }
  }

  return {
    config,
    store,
    printers,
    http: server,
    httpPort,
    mdns,
    snmp,
    async stop() {
      await mdns?.stop();
      await snmp?.stop();
      await Promise.all(printers.map((p) => p.stop()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}

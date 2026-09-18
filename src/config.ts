/**
 * Configuration from environment variables. See README.md ("Configuration").
 */
import os from 'node:os';
import { findCodePage } from './escpos/codepages.ts';
import type { PrinterConfig } from './printer/printer.ts';

export interface AppConfig {
  httpHost: string;
  httpPort: number;
  dataDir: string;
  persist: boolean;
  maxJobs: number;
  maxJobAgeHours: number;
  maxJobBytes: number;
  jobIdleTimeoutMs: number;
  drawerOpenMs: number;
  printers: PrinterConfig[];
  lanMode: boolean;
  mdns: { enabled: boolean; hostname: string; advertiseIp: string | null };
  snmp: {
    enabled: boolean;
    port: number;
    community: string;
    sysObjectId: string;
    sysLocation: string;
    sysContact: string;
  };
}

type Env = Record<string, string | undefined>;

function bool(env: Env, key: string, fallback: boolean): boolean {
  const v = env[key];
  if (v === undefined || v.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
}

function int(env: Env, key: string, fallback: number, min = 0): number {
  const v = env[key];
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`${key} must be an integer >= ${min} (got "${v}")`);
  return n;
}

function str(env: Env, key: string, fallback: string): string {
  const v = env[key];
  return v === undefined || v.trim() === '' ? fallback : v.trim();
}

/** Printable width in dots for a paper width, at 8 dots/mm (203 dpi). */
export function dotsForPaper(paperWidthMm: number): number {
  if (paperWidthMm === 58) return 384;
  if (paperWidthMm === 80) return 576;
  // Other rolls: assume ~4 mm unprintable margin on each side.
  return Math.max(96, Math.round((paperWidthMm - 8) * 8));
}

export interface PrinterSpec {
  id?: string;
  name?: string;
  port?: number;
  paperWidth?: number;
  columns?: number;
  codePage?: string;
  manufacturer?: string;
  model?: string;
  serial?: string;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'printer';
}

/** Parses "id:port[:paperMm[:columns[:codepage]]]" entries separated by "," or ";", or a JSON array. */
export function parsePrinterSpecs(value: string): PrinterSpec[] {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) throw new Error('PRINTERS JSON must be an array');
    return parsed as PrinterSpec[];
  }
  return trimmed
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const [id, port, paper, columns, codePage] = entry.split(':').map((s) => s.trim());
      const spec: PrinterSpec = { id };
      if (port) spec.port = Number(port);
      if (paper) spec.paperWidth = Number(paper);
      if (columns) spec.columns = Number(columns);
      if (codePage) spec.codePage = codePage;
      return spec;
    });
}

export function buildPrinter(spec: PrinterSpec, index: number, env: Env, host: string): PrinterConfig {
  const defaults = {
    port: int(env, 'PRINTER_PORT', 9100),
    paperWidth: int(env, 'PAPER_WIDTH', 80, 30),
    codePage: str(env, 'CODEPAGE', 'cp437'),
    manufacturer: str(env, 'PRINTER_MANUFACTURER', 'ESC/POS Simulator'),
    model: str(env, 'PRINTER_MODEL', 'Virtual Thermal Printer'),
  };
  const name = spec.name ?? (index === 0 && !spec.id ? str(env, 'PRINTER_NAME', 'Receipt printer') : spec.id ?? `printer-${index + 1}`);
  const id = slug(spec.id ?? name);
  const port = spec.port ?? defaults.port + index;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`printer "${id}": invalid port ${spec.port}`);
  const paperWidthMm = spec.paperWidth ?? defaults.paperWidth;
  if (!Number.isFinite(paperWidthMm) || paperWidthMm < 30 || paperWidthMm > 120) {
    throw new Error(`printer "${id}": paper width must be in millimetres (58, 80, ...), got ${spec.paperWidth}`);
  }
  const paperDots = dotsForPaper(paperWidthMm);
  const envColumns = index === 0 ? int(env, 'COLUMNS', 0) : 0;
  const columnsRequested = spec.columns ?? (envColumns || Math.floor(paperDots / 12));
  if (!Number.isInteger(columnsRequested) || columnsRequested < 8) throw new Error(`printer "${id}": invalid columns ${spec.columns}`);
  // Font A is 12 dots wide: N columns means an N*12 dot printable line (42 columns on 80 mm = 504 dots).
  const dotsWidth = Math.min(paperDots, columnsRequested * 12);
  const columns = Math.floor(dotsWidth / 12);
  if (columns !== columnsRequested) {
    console.warn(`[config] printer "${id}": ${columnsRequested} font-A columns do not fit ${paperWidthMm} mm paper; using ${columns}`);
  }
  const codePageName = spec.codePage ?? defaults.codePage;
  const page = findCodePage(codePageName);
  if (!page) throw new Error(`printer "${id}": unknown code page "${codePageName}"`);
  return {
    id,
    name,
    host,
    port,
    paperWidthMm,
    dotsWidth,
    columns,
    codePage: page.id,
    identity: {
      manufacturer: spec.manufacturer ?? defaults.manufacturer,
      model: spec.model ?? defaults.model,
      serial: spec.serial ?? `SIM${String(index + 1).padStart(6, '0')}`,
      firmware: 'SIM-0.1.0',
    },
  };
}

export function loadConfig(env: Env = process.env): AppConfig {
  const host = str(env, 'BIND_HOST', '0.0.0.0');
  const specs = env['PRINTERS'] ? parsePrinterSpecs(env['PRINTERS']) : [{}];
  if (specs.length === 0) throw new Error('PRINTERS is empty');
  const printers = specs.map((s, i) => buildPrinter(s, i, env, host));
  const ids = new Set<string>();
  const ports = new Set<number>();
  for (const p of printers) {
    if (ids.has(p.id)) throw new Error(`duplicate printer id "${p.id}"`);
    if (p.port !== 0 && ports.has(p.port)) throw new Error(`duplicate printer port ${p.port}`);
    ids.add(p.id);
    ports.add(p.port);
  }
  const lanMode = bool(env, 'LAN_MODE', false);
  const hostname = str(env, 'MDNS_HOSTNAME', os.hostname()).replace(/\.local\.?$/, '');
  return {
    httpHost: host,
    httpPort: int(env, 'HTTP_PORT', 8080),
    dataDir: str(env, 'DATA_DIR', './data'),
    persist: bool(env, 'PERSIST', true),
    maxJobs: int(env, 'MAX_JOBS', 500),
    maxJobAgeHours: int(env, 'MAX_JOB_AGE_HOURS', 0),
    maxJobBytes: int(env, 'MAX_JOB_BYTES', 16 * 1024 * 1024, 1024),
    jobIdleTimeoutMs: int(env, 'JOB_IDLE_TIMEOUT_MS', 0),
    drawerOpenMs: int(env, 'DRAWER_OPEN_MS', 3000),
    printers,
    lanMode,
    mdns: {
      enabled: bool(env, 'MDNS_ENABLED', lanMode),
      hostname: slug(hostname),
      advertiseIp: env['ADVERTISE_IP']?.trim() || null,
    },
    snmp: {
      enabled: bool(env, 'SNMP_ENABLED', lanMode),
      port: int(env, 'SNMP_PORT', 161),
      community: str(env, 'SNMP_COMMUNITY', 'public'),
      sysObjectId: str(env, 'SNMP_SYS_OBJECT_ID', '1.3.6.1.4.1.8072.3.2.10'),
      sysLocation: str(env, 'SNMP_SYS_LOCATION', ''),
      sysContact: str(env, 'SNMP_SYS_CONTACT', ''),
    },
  };
}

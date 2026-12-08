import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeRecord, sanitizeString } from '@bubai/telemetry/sanitize';

export type CliLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface CliLogEntry {
  ts: string;
  level: CliLogLevel;
  service: 'bubai-cli';
  event: string;
  'bubai.turn_id'?: string;
  fields?: Record<string, unknown>;
}

export interface CliLoggerOptions {
  /** Override log directory (defaults to BUBAI_LOG_DIR or ~/.bubai/logs). */
  logDir?: string;
  /** Log filename inside logDir (defaults to bridge.log). */
  fileName?: string;
  /** Rotate when current file reaches this many bytes (defaults to 10 MiB). */
  maxBytes?: number;
  /** Retention window for archived files in milliseconds (defaults to 7 days). */
  retentionMs?: number;
  /** Optional clock provider for deterministic tests. */
  now?: () => number;
}

export interface CliLogger {
  log(level: CliLogLevel, event: string, fields?: Record<string, unknown>): void;
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
  getLogFilePath(): string;
}

export const DEFAULT_CLI_LOG_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_CLI_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_CLI_LOG_FILENAME = 'bridge.log';

export function resolveCliLogDir(overrideDir?: string): string {
  const raw = overrideDir?.trim() || process.env.BUBAI_LOG_DIR?.trim();
  if (raw) return raw;
  return path.join(os.homedir(), '.bubai', 'logs');
}

function buildArchivePath(logDir: string, fileName: string, timestamp: number): string {
  const base = path.join(logDir, `${fileName}.${timestamp}`);
  if (!fs.existsSync(base)) return base;
  for (let i = 1; i < 1000; i += 1) {
    const candidate = `${base}.${i}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${base}.${process.pid}`;
}

function cleanupExpiredArchives(
  logDir: string,
  fileName: string,
  retentionMs: number,
  nowMs: number,
): void {
  const prefix = `${fileName}.`;
  let entries: string[];
  try {
    entries = fs.readdirSync(logDir);
  } catch {
    return;
  }
  const cutoff = nowMs - retentionMs;
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const fullPath = path.join(logDir, name);
    try {
      const stat = fs.lstatSync(fullPath);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (stat.mtimeMs < cutoff) {
        fs.rmSync(fullPath, { force: true });
      }
    } catch {
      /* ignore per-file cleanup errors */
    }
  }
}

function rotateIfNeeded(
  logDir: string,
  fileName: string,
  filePath: string,
  incomingBytes: number,
  maxBytes: number,
  retentionMs: number,
  nowMs: number,
): void {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return;
  }
  if (!stat.isFile()) return;
  if (stat.size >= maxBytes || (stat.size > 0 && stat.size + incomingBytes > maxBytes)) {
    const archivePath = buildArchivePath(logDir, fileName, nowMs);
    fs.renameSync(filePath, archivePath);
    cleanupExpiredArchives(logDir, fileName, retentionMs, nowMs);
  }
}

export function formatCliLogLine(
  level: CliLogLevel,
  event: string,
  fields?: Record<string, unknown>,
  nowMs = Date.now(),
): string {
  let turnId: string | undefined;
  let restFields: Record<string, unknown> | undefined;

  if (fields && typeof fields === 'object') {
    const rawTurnId =
      typeof fields['bubai.turn_id'] === 'string' && fields['bubai.turn_id'].trim()
        ? fields['bubai.turn_id'].trim()
        : typeof fields.turn_id === 'string' && fields.turn_id.trim()
          ? fields.turn_id.trim()
          : undefined;
    if (rawTurnId) {
      turnId = sanitizeString(rawTurnId, 256);
    }

    const copied: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'bubai.turn_id') continue;
      copied[k] = v;
    }
    const sanitized = sanitizeRecord(copied);
    if (Object.keys(sanitized).length > 0) {
      restFields = sanitized;
    }
  }

  const entry: CliLogEntry = {
    ts: new Date(nowMs).toISOString(),
    level,
    service: 'bubai-cli',
    event: sanitizeString(event, 256),
    ...(turnId ? { 'bubai.turn_id': turnId } : {}),
    ...(restFields ? { fields: restFields } : {}),
  };

  return `${JSON.stringify(entry)}\n`;
}

export function createCliLogger(options: CliLoggerOptions = {}): CliLogger {
  const fileName = options.fileName || DEFAULT_CLI_LOG_FILENAME;
  const maxBytes =
    typeof options.maxBytes === 'number' && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_CLI_LOG_MAX_BYTES;
  const retentionMs =
    typeof options.retentionMs === 'number' && options.retentionMs >= 0
      ? options.retentionMs
      : DEFAULT_CLI_LOG_RETENTION_MS;
  const getNow = options.now ?? (() => Date.now());

  const getLogFilePath = () => path.join(resolveCliLogDir(options.logDir), fileName);

  const log = (level: CliLogLevel, event: string, fields?: Record<string, unknown>): void => {
    try {
      const nowMs = getNow();
      const logDir = resolveCliLogDir(options.logDir);
      const filePath = path.join(logDir, fileName);
      fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      const line = formatCliLogLine(level, event, fields, nowMs);
      const lineBytes = Buffer.byteLength(line, 'utf8');
      rotateIfNeeded(logDir, fileName, filePath, lineBytes, maxBytes, retentionMs, nowMs);
      fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
    } catch {
      /* Silent fallback: logging I/O must never crash CLI or Daemon */
    }
  };

  return {
    log,
    debug: (event, fields) => log('debug', event, fields),
    info: (event, fields) => log('info', event, fields),
    warn: (event, fields) => log('warn', event, fields),
    error: (event, fields) => log('error', event, fields),
    getLogFilePath,
  };
}

export const cliLogger: CliLogger = createCliLogger();

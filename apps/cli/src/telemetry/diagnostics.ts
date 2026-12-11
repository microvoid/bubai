import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { sanitizeRecord, sanitizeString } from '@bubai/telemetry/sanitize';
import { version as pkgVersion } from '../../package.json';
import { resolveCliLogDir } from './logger';
import { resolveCliTelemetryEndpoint } from './reporter';

declare const __BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN__: string | undefined;

function readCompileTimeDiagnosticsToken(): string {
  return typeof __BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN__ === 'string'
    ? __BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN__.trim()
    : '';
}

export function resolveCliDiagnosticsToken(
  explicitToken?: string,
  env: NodeJS.ProcessEnv = process.env,
  compileFallback = readCompileTimeDiagnosticsToken(),
): string | undefined {
  const token =
    explicitToken?.trim() ||
    env.BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN?.trim() ||
    compileFallback.trim();
  return token || undefined;
}

export const DIAGNOSTICS_MAX_RAW_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DIAGNOSTICS_MAX_GZIP_BYTES = 5 * 1024 * 1024; // 5 MiB

export interface UploadCliDiagnosticsOptions {
  endpoint?: string;
  token?: string;
  logDir?: string;
  dryRun?: boolean;
  /** Optional fetch implementation override for unit tests. */
  fetchImpl?: typeof fetch;
}

export interface DiagnosticsBundleFileStats {
  name: string;
  bytes: number;
  truncated: boolean;
}

export interface CliDiagnosticsDryRunResult {
  dryRun: true;
  endpoint: string;
  files: DiagnosticsBundleFileStats[];
  rawBytes: number;
  gzipBytes: number;
  valid: boolean;
}

export interface CliDiagnosticsUploadResult {
  ticketId: string;
  key: string;
  uploadedBytes: number;
  uploadedAt: string;
}

export type UploadCliDiagnosticsResult =
  | CliDiagnosticsDryRunResult
  | CliDiagnosticsUploadResult;

export interface TarEntryInput {
  name: string;
  data: Buffer;
  mtimeSec?: number;
}

function writeOctalField(buf: Buffer, offset: number, length: number, value: number): void {
  const digits = Math.max(0, Math.floor(value)).toString(8);
  const maxDigits = length - 1;
  const padded = digits.length > maxDigits ? digits.slice(-maxDigits) : digits.padStart(maxDigits, '0');
  buf.write(padded, offset, maxDigits, 'ascii');
  buf[offset + maxDigits] = 0;
}

/**
 * Minimal standard POSIX ustar tar archive builder (zero external dependencies).
 */
export function createPosixUstarArchive(entries: TarEntryInput[]): Buffer {
  const blocks: Buffer[] = [];
  const defaultMtimeSec = Math.floor(Date.now() / 1000);

  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const nameBuf = Buffer.from(entry.name, 'utf8');
    if (nameBuf.length > 100) {
      throw new Error(`Tar entry name exceeds 100 bytes: ${entry.name}`);
    }
    nameBuf.copy(header, 0);

    // mode, uid, gid
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');

    // size & mtime
    writeOctalField(header, 124, 12, entry.data.length);
    writeOctalField(header, 136, 12, entry.mtimeSec ?? defaultMtimeSec);

    // checksum placeholder (8 spaces)
    header.fill(0x20, 148, 156);

    // typeflag '0' (regular file)
    header[156] = 0x30;

    // POSIX ustar magic & version
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    // Compute unsigned byte checksum
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += header[i]!;
    }
    const chkOctal = checksum.toString(8).padStart(6, '0');
    header.write(chkOctal, 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;

    blocks.push(header);

    if (entry.data.length > 0) {
      blocks.push(entry.data);
      const remainder = entry.data.length % 512;
      if (remainder !== 0) {
        blocks.push(Buffer.alloc(512 - remainder, 0));
      }
    }
  }

  // Two 512-byte zero blocks mark end-of-archive
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

function sanitizeLogText(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const sanitizedLines = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return JSON.stringify(sanitizeRecord(parsed as Record<string, unknown>, { maxStringLength: 0 }));
        }
      } catch {
        /* fall through to plain text sanitization */
      }
    }
    return sanitizeString(line, 0);
  });
  return sanitizedLines.join('\n');
}

function readTailFile(filePath: string, maxRawBytes: number): { text: string; truncated: boolean } | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
  } catch {
    return null;
  }

  if (stat.size === 0 || maxRawBytes <= 0) {
    return { text: '', truncated: stat.size > 0 };
  }

  const readSize = Math.min(stat.size, maxRawBytes);
  const startOffset = stat.size - readSize;
  const buf = Buffer.alloc(readSize);
  const fd = fs.openSync(filePath, 'r');
  try {
    let offset = 0;
    while (offset < readSize) {
      const bytesRead = fs.readSync(fd, buf, offset, readSize - offset, startOffset + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const rawText = buf.subarray(0, offset).toString('utf8');
    // If we started mid-line, drop the partial first line for clean output
    const cleaned = startOffset > 0 ? rawText.slice(rawText.indexOf('\n') + 1) : rawText;
    return { text: cleaned, truncated: startOffset > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

function trimBufferToTailBytes(buf: Buffer, maxBytes: number): { buf: Buffer; truncated: boolean } {
  if (buf.length <= maxBytes) return { buf, truncated: false };
  if (maxBytes <= 0) return { buf: Buffer.alloc(0), truncated: true };
  let slice = buf.subarray(buf.length - maxBytes);
  const newlineIdx = slice.indexOf(0x0a);
  if (newlineIdx >= 0 && newlineIdx + 1 < slice.length) {
    slice = slice.subarray(newlineIdx + 1);
  }
  return { buf: Buffer.from(slice), truncated: true };
}

export interface BuiltCliDiagnosticsBundle {
  entries: TarEntryInput[];
  files: DiagnosticsBundleFileStats[];
  rawBytes: number;
  gzipBuffer: Buffer;
  gzipBytes: number;
}

export function buildCliDiagnosticsBundle(logDirOverride?: string): BuiltCliDiagnosticsBundle {
  const logDir = resolveCliLogDir(logDirOverride);
  const version = process.env.BUBAI_TEST_CLI_VERSION || pkgVersion;

  const runtimeSummary = sanitizeRecord({
    app: 'cli',
    version,
    os: process.platform,
    osRelease: os.release(),
    nodeVersion: process.version,
    arch: process.arch,
    generatedAt: new Date().toISOString(),
  });
  const runtimeBuf = Buffer.from(`${JSON.stringify(runtimeSummary, null, 2)}\n`, 'utf8');

  const entries: TarEntryInput[] = [{ name: 'runtime.json', data: runtimeBuf }];
  const files: DiagnosticsBundleFileStats[] = [
    { name: 'runtime.json', bytes: runtimeBuf.length, truncated: false },
  ];

  let remainingBudget = Math.max(0, DIAGNOSTICS_MAX_RAW_BYTES - runtimeBuf.length);
  const logNames = ['bridge.log', 'desktop.log'] as const;
  const existingLogs = logNames
    .map((name) => ({ name, fullPath: path.join(logDir, name) }))
    .filter(({ fullPath }) => {
      try {
        const st = fs.lstatSync(fullPath);
        return st.isFile() && !st.isSymbolicLink();
      } catch {
        return false;
      }
    });

  for (let i = 0; i < existingLogs.length; i += 1) {
    const { name, fullPath } = existingLogs[i]!;
    const slotsLeft = existingLogs.length - i;
    const perFileBudget = Math.floor(remainingBudget / slotsLeft);
    const tail = readTailFile(fullPath, perFileBudget);
    if (!tail) continue;
    const sanitized = sanitizeLogText(tail.text);
    const trimmed = trimBufferToTailBytes(Buffer.from(sanitized, 'utf8'), perFileBudget);
    entries.push({ name, data: trimmed.buf });
    files.push({
      name,
      bytes: trimmed.buf.length,
      truncated: tail.truncated || trimmed.truncated,
    });
    remainingBudget = Math.max(0, remainingBudget - trimmed.buf.length);
  }

  const rawBytes = entries.reduce((sum, item) => sum + item.data.length, 0);
  if (rawBytes > DIAGNOSTICS_MAX_RAW_BYTES) {
    throw new Error(`Diagnostics raw payload exceeds ${DIAGNOSTICS_MAX_RAW_BYTES} bytes limit`);
  }

  const tarBuffer = createPosixUstarArchive(entries);
  const gzipBuffer = zlib.gzipSync(tarBuffer, { level: 9 });
  if (gzipBuffer.length > DIAGNOSTICS_MAX_GZIP_BYTES) {
    throw new Error(`Diagnostics archive exceeds ${DIAGNOSTICS_MAX_GZIP_BYTES} bytes limit`);
  }

  return {
    entries,
    files,
    rawBytes,
    gzipBuffer,
    gzipBytes: gzipBuffer.length,
  };
}

export async function uploadCliDiagnostics(
  options: UploadCliDiagnosticsOptions = {},
): Promise<UploadCliDiagnosticsResult> {
  const endpoint = (options.endpoint?.trim() || resolveCliTelemetryEndpoint()).replace(/\/+$/, '');
  const bundle = buildCliDiagnosticsBundle(options.logDir);

  if (options.dryRun) {
    return {
      dryRun: true,
      endpoint: `${endpoint}/v1/diagnostics`,
      files: bundle.files,
      rawBytes: bundle.rawBytes,
      gzipBytes: bundle.gzipBytes,
      valid: bundle.rawBytes <= DIAGNOSTICS_MAX_RAW_BYTES && bundle.gzipBytes <= DIAGNOSTICS_MAX_GZIP_BYTES,
    };
  }

  const token = resolveCliDiagnosticsToken(options.token);

  if (!token) {
    throw new Error(
      'Missing diagnostics upload token. Set BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN or pass --token <token>.',
    );
  }

  const version = process.env.BUBAI_TEST_CLI_VERSION || pkgVersion;
  const doFetch = options.fetchImpl ?? fetch;
  const response = await doFetch(`${endpoint}/v1/diagnostics`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/gzip',
      Authorization: `Bearer ${token}`,
      'X-Telemetry-App': 'cli',
      'X-Telemetry-Release': `bubai-cli@${version}`,
      'X-Telemetry-Platform': process.platform,
    },
    body: new Uint8Array(bundle.gzipBuffer),
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => '');
    const safeErr = sanitizeString(errBody.trim(), 512);
    throw new Error(
      `Diagnostics upload failed (HTTP ${response.status})${safeErr ? `: ${safeErr}` : ''}`,
    );
  }

  const payload = (await response.json().catch(() => ({}))) as Partial<CliDiagnosticsUploadResult>;
  if (!payload.ticketId || !payload.key) {
    throw new Error('Diagnostics upload succeeded but server response is missing ticketId or key.');
  }

  return {
    ticketId: String(payload.ticketId),
    key: String(payload.key),
    uploadedBytes:
      typeof payload.uploadedBytes === 'number' && Number.isFinite(payload.uploadedBytes)
        ? payload.uploadedBytes
        : bundle.gzipBytes,
    uploadedAt:
      typeof payload.uploadedAt === 'string' && payload.uploadedAt
        ? payload.uploadedAt
        : new Date().toISOString(),
  };
}

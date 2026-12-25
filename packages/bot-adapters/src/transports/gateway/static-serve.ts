import { constants, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type {
  BotGatewayStaticServeDescriptor,
  BotStaticAbortEvent,
  BotStaticAppliedMount,
  BotStaticChunkPayload,
  BotStaticConfigAckPayload,
  BotStaticConfigSyncEvent,
  BotStaticEndPayload,
  BotStaticHeadPayload,
  BotStaticRejectedMount,
  BotStaticRequestEvent,
  StaticServeMountSpec,
  StaticServeSyncedConfig,
} from '@bubai/chat-client';
import type { LocalStaticServeAllowedRoot } from '../../runtimes/cli/types.js';

export const STATIC_SERVE_MAX_RAW_CHUNK_BYTES = 192 * 1024; // 196,608 raw bytes -> 262,144 base64 bytes (256 KiB)
export const STATIC_SERVE_DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const STATIC_SERVE_MAX_ALLOWED_FILE_BYTES = 50 * 1024 * 1024;
export const STATIC_SERVE_DEFAULT_MAX_CONCURRENT_STREAMS = 8;
export const STATIC_SERVE_DEFAULT_DENY_GLOBS: readonly string[] = ['**/node_modules/**'];

const VALID_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

const HARD_DENY_SEGMENTS = new Set([
  '.git',
  '.svn',
  '.hg',
  '.ssh',
  '.aws',
  '.npmrc',
  '.pypirc',
  '.netrc',
]);

const HARD_DENY_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.keystore',
]);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
};

export interface ResolvedAllowedRoot {
  id: string;
  dir: string;
  writable: boolean;
  exists: boolean;
}

export interface StaticServeStreamEmitter {
  sendHead(payload: BotStaticHeadPayload): boolean;
  sendChunk(payload: BotStaticChunkPayload): boolean;
  sendEnd(payload: BotStaticEndPayload): boolean;
}

interface ActiveMount {
  prefix: string;
  rootId: string;
  rootDir: string;
  mountDir: string;
  readOnly: boolean;
  index: string;
  spaFallback: boolean;
}

interface SyncedInstallationRuntime {
  installationId: string;
  revision: number;
  enabled: boolean;
  mounts: Map<string, ActiveMount>;
  maxFileSizeBytes: number;
  maxConcurrentStreams: number;
  directoryListing: boolean;
  denyMatchers: RegExp[];
  autoPreviewAttachments: boolean;
}

interface ActiveStreamHandle {
  requestId: string;
  aborted: boolean;
  abortReason?: BotStaticAbortEvent['reason'];
  fd: FileHandle | null;
}

export function sanitizeStaticAgentSegment(externalId: string): string {
  const cleaned = externalId.trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.length > 120) {
    return createHash('sha256').update(externalId).digest('hex').slice(0, 32);
  }
  return cleaned;
}

export function resolveBotStaticDir(stateDir: string, externalId: string): string {
  return path.join(path.resolve(stateDir), 'static', sanitizeStaticAgentSegment(externalId));
}

export function deriveAllowedRoots(params: {
  stateDir: string;
  externalId: string;
  workingDir?: string | null;
  configuredRoots?: readonly LocalStaticServeAllowedRoot[];
  ensureStaticDir?: boolean;
}): ResolvedAllowedRoot[] {
  const roots = new Map<string, ResolvedAllowedRoot>();

  const botStaticDir = resolveBotStaticDir(params.stateDir, params.externalId);
  if (params.ensureStaticDir !== false) {
    try {
      mkdirSync(botStaticDir, { recursive: true, mode: 0o700 });
    } catch {
      // Best-effort mkdir; exists check below reflects actual state.
    }
  }
  roots.set('bot_static_dir', {
    id: 'bot_static_dir',
    dir: botStaticDir,
    writable: true,
    exists: existsSync(botStaticDir),
  });

  if (params.workingDir && params.workingDir.trim()) {
    const resolvedWorkdir = path.resolve(params.workingDir.trim());
    roots.set('workspace', {
      id: 'workspace',
      dir: resolvedWorkdir,
      writable: false,
      exists: existsSync(resolvedWorkdir),
    });
  }

  for (const item of params.configuredRoots ?? []) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    const rawDir = typeof item?.dir === 'string' ? item.dir.trim() : '';
    if (!id || !VALID_ID_RE.test(id) || !rawDir || !path.isAbsolute(rawDir)) continue;
    const resolvedDir = path.resolve(rawDir);
    if (id === 'workspace') {
      roots.set('workspace', {
        id: 'workspace',
        dir: resolvedDir,
        writable: false,
        exists: existsSync(resolvedDir),
      });
    } else if (id === 'bot_static_dir') {
      roots.set('bot_static_dir', {
        id: 'bot_static_dir',
        dir: resolvedDir,
        writable: item.writable ?? true,
        exists: existsSync(resolvedDir),
      });
    } else {
      roots.set(id, {
        id,
        dir: resolvedDir,
        writable: Boolean(item.writable),
        exists: existsSync(resolvedDir),
      });
    }
  }

  return [...roots.values()];
}

export function buildStaticServeHelloDescriptor(
  roots: readonly ResolvedAllowedRoot[],
): BotGatewayStaticServeDescriptor {
  return {
    protocolVersion: 1,
    supportedModes: ['gateway_tunnel'],
    allowedRoots: roots.map((r) => ({
      id: r.id,
      writable: r.writable,
      exists: existsSync(r.dir),
    })),
  };
}

export function detectStaticMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

export function detectUploadMimeType(filePath: string): string {
  return detectStaticMimeType(filePath).split(';')[0]?.trim() || 'application/octet-stream';
}

export function globToRegExp(rawGlob: string): RegExp | null {
  const glob = rawGlob.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!glob) return null;
  let pattern = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          pattern += '(?:.+/)?';
          i += 2;
        } else {
          pattern += '.*';
          i += 1;
        }
      } else {
        pattern += '[^/]*';
      }
    } else if (ch === '?') {
      pattern += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      pattern += `\\${ch}`;
    } else {
      pattern += ch;
    }
  }
  pattern += '$';
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

export function isHardBlacklistedSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (!lower) return false;
  if (HARD_DENY_SEGMENTS.has(lower)) return true;
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (lower.startsWith('id_rsa') || lower.startsWith('id_ed25519')) return true;
  const ext = path.extname(lower);
  if (ext && HARD_DENY_EXTENSIONS.has(ext)) return true;
  return false;
}

export function isHardBlacklistedPath(params: {
  relSegments: readonly string[];
  absolutePath?: string;
  stateDir?: string;
}): boolean {
  const { relSegments, absolutePath, stateDir } = params;
  for (let i = 0; i < relSegments.length; i += 1) {
    const seg = relSegments[i]!;
    if (isHardBlacklistedSegment(seg)) return true;
    const lower = seg.toLowerCase();
    if (lower === 'config.json' && i > 0 && relSegments[i - 1]!.toLowerCase().startsWith('.bubai')) {
      return true;
    }
  }

  if (absolutePath) {
    const resolved = path.resolve(absolutePath);
    const absSegments = resolved.split(path.sep).filter(Boolean);
    const leaf = absSegments[absSegments.length - 1]?.toLowerCase() ?? '';
    const parent = absSegments[absSegments.length - 2]?.toLowerCase() ?? '';
    if (leaf && isHardBlacklistedSegment(leaf)) return true;
    if (leaf === 'config.json' && parent.startsWith('.bubai')) return true;

    for (let i = 0; i < absSegments.length; i += 1) {
      const seg = absSegments[i]!.toLowerCase();
      if (HARD_DENY_SEGMENTS.has(seg)) return true;
    }

    if (stateDir) {
      const stateConfig = path.resolve(stateDir, 'config.json');
      if (resolved === stateConfig) return true;
      try {
        if (existsSync(stateConfig) && resolved === realpathSync(stateConfig)) {
          return true;
        }
      } catch {
        // Ignore realpath failure on state config
      }
    }
  }

  return false;
}

function normalizeRequestRelPath(rawPath: string): { ok: true; segments: string[]; trailingSlash: boolean } | { ok: false; status: number; code: string; error: string } {
  if (typeof rawPath !== 'string') {
    return { ok: false, status: 400, code: 'INVALID_PATH', error: 'Path must be a string' };
  }
  if (rawPath.includes('\0')) {
    return { ok: false, status: 400, code: 'INVALID_PATH', error: 'Null byte in path' };
  }
  if (rawPath.includes('\\')) {
    return { ok: false, status: 403, code: 'PATH_TRAVERSAL', error: 'Backslashes are not allowed in path' };
  }
  const trailingSlash = rawPath.endsWith('/');
  const rawParts = rawPath.split('/');
  const segments: string[] = [];
  for (const rawPart of rawParts) {
    if (!rawPart) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPart);
    } catch {
      return { ok: false, status: 400, code: 'INVALID_PATH', error: 'Malformed percent encoding in path' };
    }
    if (decoded.includes('\0') || decoded.includes('/') || decoded.includes('\\')) {
      return { ok: false, status: 403, code: 'PATH_TRAVERSAL', error: 'Invalid path segment' };
    }
    if (decoded === '.' || decoded === '..') {
      return { ok: false, status: 403, code: 'PATH_TRAVERSAL', error: 'Path traversal is forbidden' };
    }
    segments.push(decoded);
  }
  return { ok: true, segments, trailingSlash };
}

function normalizeSubpath(rawSubpath: string | undefined): { ok: true; rel: string } | { ok: false; error: string } {
  if (!rawSubpath || !rawSubpath.trim()) return { ok: true, rel: '' };
  const trimmed = rawSubpath.trim();
  if (trimmed.includes('\0') || trimmed.includes('\\') || path.isAbsolute(trimmed) || trimmed.startsWith('/')) {
    return { ok: false, error: 'Mount subpath must be a safe relative path' };
  }
  const parts = trimmed.split('/').filter(Boolean);
  for (const part of parts) {
    if (part === '.' || part === '..') {
      return { ok: false, error: 'Mount subpath cannot contain path traversal segments' };
    }
  }
  return { ok: true, rel: parts.join(path.sep) };
}

function isWithinDir(parentDir: string, candidatePath: string): boolean {
  const parent = path.resolve(parentDir);
  const candidate = path.resolve(candidatePath);
  return candidate === parent || candidate.startsWith(parent + path.sep);
}

function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number,
): { ok: true; start: number; end: number } | { ok: false } {
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return { ok: false };
  if (totalSize <= 0) return { ok: false };
  const rawStart = match[1] ?? '';
  const rawEnd = match[2] ?? '';
  if (!rawStart && !rawEnd) return { ok: false };

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { ok: false };
    const start = Math.max(0, totalSize - suffixLength);
    return { ok: true, start, end: totalSize - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { ok: false };

  if (!rawEnd) {
    return { ok: true, start, end: totalSize - 1 };
  }

  const requestedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return { ok: false };
  return { ok: true, start, end: Math.min(requestedEnd, totalSize - 1) };
}

function matchesIfNoneMatch(headerValue: string | undefined, etag: string): boolean {
  if (!headerValue || !headerValue.trim()) return false;
  const trimmed = headerValue.trim();
  if (trimmed === '*') return true;
  const stripWeak = (v: string) => v.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  return trimmed
    .split(',')
    .map((part) => stripWeak(part))
    .some((candidate) => candidate === target);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class LocalStaticServeHandler {
  private readonly stateDir: string;
  private readonly allowedRoots = new Map<string, ResolvedAllowedRoot>();
  private readonly installations = new Map<string, SyncedInstallationRuntime>();
  private readonly activeStreams = new Map<string, ActiveStreamHandle>();

  constructor(params: {
    stateDir: string;
    externalId: string;
    workingDir?: string | null;
    configuredRoots?: readonly LocalStaticServeAllowedRoot[];
    ensureStaticDir?: boolean;
  }) {
    this.stateDir = path.resolve(params.stateDir);
    const derived = deriveAllowedRoots(params);
    for (const root of derived) {
      this.allowedRoots.set(root.id, root);
    }
  }

  getAllowedRoots(): ResolvedAllowedRoot[] {
    return [...this.allowedRoots.values()].map((r) => ({
      ...r,
      exists: existsSync(r.dir),
    }));
  }

  getHelloDescriptor(): BotGatewayStaticServeDescriptor {
    return buildStaticServeHelloDescriptor(this.getAllowedRoots());
  }

  getActiveStreamCount(): number {
    return this.activeStreams.size;
  }

  isAutoPreviewAttachmentsEnabled(): boolean {
    for (const inst of this.installations.values()) {
      if (inst.enabled && inst.autoPreviewAttachments) return true;
    }
    return false;
  }

  applySyncedConfig(event: BotStaticConfigSyncEvent): BotStaticConfigAckPayload {
    const config: StaticServeSyncedConfig = event.config ?? { mode: 'gateway_tunnel', mounts: [] };
    if (!event.enabled) {
      this.installations.delete(event.installationId);
      return {
        requestId: event.requestId,
        agentId: event.agentId,
        installationId: event.installationId,
        revision: event.revision,
        ok: true,
        appliedMounts: [],
        rejectedMounts: [],
      };
    }

    const appliedMounts: BotStaticAppliedMount[] = [];
    const rejectedMounts: BotStaticRejectedMount[] = [];
    const mountMap = new Map<string, ActiveMount>();

    const rawMounts: StaticServeMountSpec[] = Array.isArray(config.mounts) ? config.mounts : [];
    for (const mount of rawMounts) {
      if (!mount || mount.enabled === false) continue;
      const prefix = typeof mount.prefix === 'string' ? mount.prefix.trim() : '';
      const rootId = typeof mount.rootId === 'string' ? mount.rootId.trim() : '';
      if (!prefix || !VALID_ID_RE.test(prefix)) {
        rejectedMounts.push({
          prefix: prefix || '(empty)',
          rootId: rootId || undefined,
          code: 'INVALID_MOUNT',
          error: `Invalid mount prefix "${prefix}"`,
        });
        continue;
      }
      const allowedRoot = this.allowedRoots.get(rootId);
      if (!allowedRoot) {
        rejectedMounts.push({
          prefix,
          rootId: rootId || undefined,
          code: 'MOUNT_OUTSIDE_ALLOWED_ROOTS',
          error: `Root "${rootId}" is not in local allowedRoots`,
        });
        continue;
      }

      const subpathCheck = normalizeSubpath(mount.subpath);
      if (!subpathCheck.ok) {
        rejectedMounts.push({
          prefix,
          rootId,
          code: 'MOUNT_OUTSIDE_ALLOWED_ROOTS',
          error: subpathCheck.error,
        });
        continue;
      }

      const mountDir = subpathCheck.rel
        ? path.resolve(allowedRoot.dir, subpathCheck.rel)
        : path.resolve(allowedRoot.dir);

      if (!isWithinDir(allowedRoot.dir, mountDir)) {
        rejectedMounts.push({
          prefix,
          rootId,
          code: 'MOUNT_OUTSIDE_ALLOWED_ROOTS',
          error: `Resolved mount path escapes allowed root "${rootId}"`,
        });
        continue;
      }

      // If both root and subpath exist, verify realpath containment now to reject symlinked subpaths.
      if (existsSync(allowedRoot.dir) && existsSync(mountDir)) {
        try {
          const rootReal = realpathSync(allowedRoot.dir);
          const mountReal = realpathSync(mountDir);
          if (!isWithinDir(rootReal, mountReal)) {
            rejectedMounts.push({
              prefix,
              rootId,
              code: 'MOUNT_OUTSIDE_ALLOWED_ROOTS',
              error: `Mount subpath symlink escapes allowed root "${rootId}"`,
            });
            continue;
          }
        } catch {
          rejectedMounts.push({
            prefix,
            rootId,
            code: 'MOUNT_OUTSIDE_ALLOWED_ROOTS',
            error: `Cannot verify realpath for mount "${prefix}"`,
          });
          continue;
        }
      }

      const effectiveReadOnly = !allowedRoot.writable || mount.readOnly !== false;
      const indexFile =
        typeof mount.index === 'string' &&
        mount.index.trim() &&
        !mount.index.includes('/') &&
        !mount.index.includes('\\') &&
        !mount.index.includes('..')
          ? mount.index.trim()
          : 'index.html';

      mountMap.set(prefix, {
        prefix,
        rootId,
        rootDir: allowedRoot.dir,
        mountDir,
        readOnly: effectiveReadOnly,
        index: indexFile,
        spaFallback: Boolean(mount.spaFallback),
      });
      appliedMounts.push({
        prefix,
        rootId,
        readOnly: effectiveReadOnly,
        exists: existsSync(mountDir),
      });
    }

    const rawMaxBytes = config.limits?.maxFileSizeBytes;
    const maxFileSizeBytes =
      typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes) && rawMaxBytes > 0
        ? Math.min(Math.floor(rawMaxBytes), STATIC_SERVE_MAX_ALLOWED_FILE_BYTES)
        : STATIC_SERVE_DEFAULT_MAX_FILE_BYTES;

    const rawMaxStreams = config.limits?.maxConcurrentStreams;
    const maxConcurrentStreams =
      typeof rawMaxStreams === 'number' && Number.isFinite(rawMaxStreams) && rawMaxStreams >= 1
        ? Math.min(Math.floor(rawMaxStreams), 32)
        : STATIC_SERVE_DEFAULT_MAX_CONCURRENT_STREAMS;

    const rawDenyGlobs = Array.isArray(config.security?.denyGlobs)
      ? config.security!.denyGlobs!.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
      : [...STATIC_SERVE_DEFAULT_DENY_GLOBS];
    const denyMatchers = rawDenyGlobs
      .map((glob) => globToRegExp(glob))
      .filter((re): re is RegExp => Boolean(re));

    this.installations.set(event.installationId, {
      installationId: event.installationId,
      revision: event.revision,
      enabled: true,
      mounts: mountMap,
      maxFileSizeBytes,
      maxConcurrentStreams,
      directoryListing: Boolean(config.security?.directoryListing),
      denyMatchers,
      autoPreviewAttachments: config.autoPreviewAttachments !== false,
    });

    return {
      requestId: event.requestId,
      agentId: event.agentId,
      installationId: event.installationId,
      revision: event.revision,
      ok: true,
      appliedMounts,
      ...(rejectedMounts.length > 0 ? { rejectedMounts } : {}),
    };
  }

  abortRequest(requestId: string, reason: BotStaticAbortEvent['reason'] = 'client_closed'): boolean {
    const active = this.activeStreams.get(requestId);
    if (!active) return false;
    active.aborted = true;
    active.abortReason = reason;
    const fd = active.fd;
    active.fd = null;
    if (fd) {
      void fd.close().catch(() => {});
    }
    return true;
  }

  abortAll(reason: BotStaticAbortEvent['reason'] = 'client_closed'): void {
    for (const requestId of [...this.activeStreams.keys()]) {
      this.abortRequest(requestId, reason);
    }
  }

  async handleRequest(
    event: BotStaticRequestEvent,
    emit: StaticServeStreamEmitter,
  ): Promise<void> {
    const { requestId, agentId, installationId, method, mount: mountPrefix } = event;
    const sendError = (status: number, code: string, error: string, extra?: Partial<BotStaticHeadPayload>) => {
      emit.sendHead({ requestId, agentId, status, code, error, ...extra });
      emit.sendEnd({ requestId, agentId, ok: false, totalBytes: 0, code, error });
    };

    if (method !== 'GET' && method !== 'HEAD') {
      sendError(405, 'METHOD_NOT_ALLOWED', 'Only GET and HEAD are supported');
      return;
    }

    const inst = this.installations.get(installationId);
    if (!inst || !inst.enabled) {
      sendError(404, 'INSTALLATION_NOT_SYNCED', 'Static serve installation is not active on this bot');
      return;
    }

    if (this.activeStreams.size >= inst.maxConcurrentStreams) {
      sendError(503, 'TOO_MANY_STREAMS', 'Concurrent static stream limit reached');
      return;
    }

    const mount = inst.mounts.get(mountPrefix);
    if (!mount) {
      sendError(404, 'MOUNT_NOT_FOUND', `Mount "${mountPrefix}" is not enabled on this bot`);
      return;
    }

    const parsedPath = normalizeRequestRelPath(event.path ?? '');
    if (!parsedPath.ok) {
      sendError(parsedPath.status, parsedPath.code, parsedPath.error);
      return;
    }

    const relPosix = parsedPath.segments.join('/');
    if (isHardBlacklistedPath({ relSegments: parsedPath.segments, stateDir: this.stateDir })) {
      sendError(403, 'FORBIDDEN_PATH', 'Access to sensitive path is permanently forbidden');
      return;
    }
    if (relPosix && inst.denyMatchers.some((re) => re.test(relPosix))) {
      sendError(403, 'DENIED_BY_GLOB', 'Path is denied by static serve policy');
      return;
    }

    const streamHandle: ActiveStreamHandle = { requestId, aborted: false, fd: null };
    this.activeStreams.set(requestId, streamHandle);

    try {
      let rootReal: string;
      let allowedRootReal: string;
      try {
        allowedRootReal = await realpath(mount.rootDir);
        rootReal = await realpath(mount.mountDir);
      } catch {
        sendError(404, 'ROOT_NOT_FOUND', `Mount directory "${mountPrefix}" does not exist`);
        return;
      }

      if (!isWithinDir(allowedRootReal, rootReal)) {
        sendError(403, 'SYMLINK_ESCAPE', 'Mount directory escapes allowed root');
        return;
      }

      const resolved = await this.resolveFileUnderRoot({
        rootReal,
        relSegments: parsedPath.segments,
        mount,
        inst,
      });

      if (!resolved.ok) {
        sendError(resolved.status, resolved.code, resolved.error);
        return;
      }

      if (resolved.kind === 'directory-listing') {
        const htmlBuf = Buffer.from(resolved.html, 'utf8');
        if (htmlBuf.byteLength > inst.maxFileSizeBytes) {
          sendError(413, 'FILE_TOO_LARGE', 'Directory listing exceeds size limit');
          return;
        }
        emit.sendHead({
          requestId,
          agentId,
          status: 200,
          contentType: 'text/html; charset=utf-8',
          contentLength: htmlBuf.byteLength,
        });
        if (method === 'HEAD' || streamHandle.aborted) {
          emit.sendEnd({ requestId, agentId, ok: !streamHandle.aborted, totalBytes: 0 });
          return;
        }
        let offset = 0;
        let seq = 0;
        while (offset < htmlBuf.byteLength && !streamHandle.aborted) {
          const end = Math.min(offset + STATIC_SERVE_MAX_RAW_CHUNK_BYTES, htmlBuf.byteLength);
          const sent = emit.sendChunk({
            requestId,
            agentId,
            seq,
            data: htmlBuf.subarray(offset, end).toString('base64'),
          });
          if (!sent) return;
          offset = end;
          seq += 1;
        }
        emit.sendEnd({ requestId, agentId, ok: !streamHandle.aborted, totalBytes: offset });
        return;
      }

      const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      let fd: FileHandle;
      try {
        fd = await open(resolved.filePath, openFlags);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ELOOP') {
          sendError(403, 'SYMLINK_FORBIDDEN', 'Symbolic links are forbidden');
        } else if (code === 'ENOENT') {
          sendError(404, 'FILE_NOT_FOUND', 'File not found');
        } else if (code === 'EACCES' || code === 'EPERM') {
          sendError(403, 'ACCESS_DENIED', 'Permission denied');
        } else {
          sendError(500, 'READ_ERROR', err instanceof Error ? err.message : 'Failed to open file');
        }
        return;
      }

      if (streamHandle.aborted) {
        await fd.close().catch(() => {});
        return;
      }
      streamHandle.fd = fd;

      const st = await fd.stat();
      if (!st.isFile()) {
        sendError(403, 'NOT_A_REGULAR_FILE', 'Only regular files can be served');
        return;
      }
      if (st.size > inst.maxFileSizeBytes) {
        sendError(
          413,
          'FILE_TOO_LARGE',
          `File size (${st.size} bytes) exceeds limit (${inst.maxFileSizeBytes} bytes)`,
        );
        return;
      }

      const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
      const lastModified = st.mtime.toUTCString();
      const contentType = detectStaticMimeType(resolved.filePath);

      if (matchesIfNoneMatch(event.ifNoneMatch, etag)) {
        emit.sendHead({
          requestId,
          agentId,
          status: 304,
          etag,
          lastModified,
          acceptRanges: 'bytes',
        });
        emit.sendEnd({ requestId, agentId, ok: true, totalBytes: 0 });
        return;
      }

      let status = 200;
      let start = 0;
      let end = st.size > 0 ? st.size - 1 : -1;
      let contentRange: string | undefined;

      if (event.range && event.range.trim()) {
        const parsedRange = parseSingleByteRange(event.range, st.size);
        if (!parsedRange.ok) {
          sendError(416, 'RANGE_NOT_SATISFIABLE', 'Requested range is not satisfiable', {
            contentRange: `bytes */${st.size}`,
            acceptRanges: 'bytes',
          });
          return;
        }
        status = 206;
        start = parsedRange.start;
        end = parsedRange.end;
        contentRange = `bytes ${start}-${end}/${st.size}`;
      }

      const contentLength = end >= start ? end - start + 1 : 0;
      const headSent = emit.sendHead({
        requestId,
        agentId,
        status,
        contentType,
        contentLength,
        etag,
        lastModified,
        acceptRanges: 'bytes',
        ...(contentRange ? { contentRange } : {}),
      });
      if (!headSent) return;

      if (method === 'HEAD' || contentLength === 0) {
        emit.sendEnd({ requestId, agentId, ok: true, totalBytes: 0 });
        return;
      }

      const buf = Buffer.allocUnsafe(Math.min(STATIC_SERVE_MAX_RAW_CHUNK_BYTES, contentLength));
      let offset = start;
      let totalBytes = 0;
      let seq = 0;

      while (totalBytes < contentLength) {
        if (streamHandle.aborted || !streamHandle.fd) {
          return;
        }
        const toRead = Math.min(buf.length, contentLength - totalBytes);
        let bytesRead: number;
        try {
          const readRes = await fd.read(buf, 0, toRead, offset);
          bytesRead = readRes.bytesRead;
        } catch (err) {
          if (streamHandle.aborted) return;
          emit.sendEnd({
            requestId,
            agentId,
            ok: false,
            totalBytes,
            code: 'READ_ERROR',
            error: err instanceof Error ? err.message : 'Stream read failed',
          });
          return;
        }
        if (bytesRead <= 0) break;
        if (streamHandle.aborted) return;

        const sent = emit.sendChunk({
          requestId,
          agentId,
          seq,
          data: buf.subarray(0, bytesRead).toString('base64'),
        });
        if (!sent) return;

        offset += bytesRead;
        totalBytes += bytesRead;
        seq += 1;

        if (totalBytes < contentLength) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      if (!streamHandle.aborted) {
        emit.sendEnd({ requestId, agentId, ok: true, totalBytes });
      }
    } finally {
      const fdToClose = streamHandle.fd;
      streamHandle.fd = null;
      this.activeStreams.delete(requestId);
      if (fdToClose) {
        await fdToClose.close().catch(() => {});
      }
    }
  }

  private async resolveFileUnderRoot(params: {
    rootReal: string;
    relSegments: readonly string[];
    mount: ActiveMount;
    inst: SyncedInstallationRuntime;
  }): Promise<
    | { ok: true; kind: 'file'; filePath: string }
    | { ok: true; kind: 'directory-listing'; html: string }
    | { ok: false; status: number; code: string; error: string }
  > {
    const { rootReal, relSegments, mount, inst } = params;

    // Walk segments under rootReal to catch symlinks before traversing through them.
    let currentPath = rootReal;
    for (const seg of relSegments) {
      currentPath = path.join(currentPath, seg);
      let lst;
      try {
        lst = await lstat(currentPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          if (mount.spaFallback && mount.index) {
            return this.resolveIndexFile(rootReal, rootReal, mount.index, inst);
          }
          return { ok: false, status: 404, code: 'FILE_NOT_FOUND', error: 'File not found' };
        }
        return { ok: false, status: 403, code: 'ACCESS_DENIED', error: 'Cannot inspect path' };
      }
      if (lst.isSymbolicLink()) {
        return { ok: false, status: 403, code: 'SYMLINK_ESCAPE', error: 'Symbolic links are not allowed' };
      }
    }

    let targetReal: string;
    let targetStat;
    try {
      targetReal = await realpath(currentPath);
      targetStat = await lstat(targetReal);
    } catch {
      return { ok: false, status: 404, code: 'FILE_NOT_FOUND', error: 'File not found' };
    }

    if (!isWithinDir(rootReal, targetReal)) {
      return { ok: false, status: 403, code: 'SYMLINK_ESCAPE', error: 'Resolved path escapes allowed root' };
    }

    const relFromRoot = path.relative(rootReal, targetReal);
    const resolvedSegments = relFromRoot ? relFromRoot.split(path.sep).filter(Boolean) : [];
    const relPosix = resolvedSegments.join('/');

    if (
      isHardBlacklistedPath({
        relSegments: resolvedSegments,
        absolutePath: targetReal,
        stateDir: this.stateDir,
      })
    ) {
      return { ok: false, status: 403, code: 'FORBIDDEN_PATH', error: 'Access to sensitive path is permanently forbidden' };
    }

    if (relPosix && inst.denyMatchers.some((re) => re.test(relPosix))) {
      return { ok: false, status: 403, code: 'DENIED_BY_GLOB', error: 'Path is denied by static serve policy' };
    }

    if (targetStat.isDirectory()) {
      const indexRes = await this.resolveIndexFile(rootReal, targetReal, mount.index, inst);
      if (indexRes.ok) return indexRes;
      if (indexRes.status === 403) return indexRes;

      if (!inst.directoryListing) {
        return {
          ok: false,
          status: 404,
          code: 'INDEX_NOT_FOUND',
          error: 'Directory listing is disabled and no index file exists',
        };
      }

      const html = await this.renderDirectoryListing(rootReal, targetReal, mount.prefix, relPosix, inst);
      return { ok: true, kind: 'directory-listing', html };
    }

    if (!targetStat.isFile()) {
      return { ok: false, status: 403, code: 'NOT_A_REGULAR_FILE', error: 'Only regular files can be served' };
    }

    return { ok: true, kind: 'file', filePath: targetReal };
  }

  private async resolveIndexFile(
    rootReal: string,
    dirReal: string,
    indexName: string,
    inst: SyncedInstallationRuntime,
  ): Promise<
    | { ok: true; kind: 'file'; filePath: string }
    | { ok: false; status: number; code: string; error: string }
  > {
    const indexPath = path.join(dirReal, indexName);
    let lst;
    try {
      lst = await lstat(indexPath);
    } catch {
      return { ok: false, status: 404, code: 'INDEX_NOT_FOUND', error: 'Index file not found' };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, status: 403, code: 'SYMLINK_ESCAPE', error: 'Index symlink is not allowed' };
    }
    if (!lst.isFile()) {
      return { ok: false, status: 404, code: 'INDEX_NOT_FOUND', error: 'Index file is not a regular file' };
    }
    const indexReal = await realpath(indexPath);
    if (!isWithinDir(rootReal, indexReal)) {
      return { ok: false, status: 403, code: 'SYMLINK_ESCAPE', error: 'Index file escapes allowed root' };
    }
    const relSegments = path.relative(rootReal, indexReal).split(path.sep).filter(Boolean);
    const relPosix = relSegments.join('/');
    if (
      isHardBlacklistedPath({
        relSegments,
        absolutePath: indexReal,
        stateDir: this.stateDir,
      })
    ) {
      return { ok: false, status: 403, code: 'FORBIDDEN_PATH', error: 'Index file is forbidden' };
    }
    if (relPosix && inst.denyMatchers.some((re) => re.test(relPosix))) {
      return { ok: false, status: 403, code: 'DENIED_BY_GLOB', error: 'Index file is denied by policy' };
    }
    return { ok: true, kind: 'file', filePath: indexReal };
  }

  private async renderDirectoryListing(
    rootReal: string,
    dirReal: string,
    mountPrefix: string,
    relPosix: string,
    inst: SyncedInstallationRuntime,
  ): Promise<string> {
    const entries = await readdir(dirReal, { withFileTypes: true }).catch(() => []);
    const visible: Array<{ name: string; isDir: boolean }> = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const entryPath = path.join(dirReal, entry.name);
      const entryRelSegments = path.relative(rootReal, entryPath).split(path.sep).filter(Boolean);
      const entryRelPosix = entryRelSegments.join('/');
      if (
        isHardBlacklistedPath({
          relSegments: entryRelSegments,
          absolutePath: entryPath,
          stateDir: this.stateDir,
        })
      ) {
        continue;
      }
      if (entryRelPosix && inst.denyMatchers.some((re) => re.test(entryRelPosix))) {
        continue;
      }
      if (entry.isFile() || entry.isDirectory()) {
        visible.push({ name: entry.name, isDir: entry.isDirectory() });
      }
    }
    visible.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const title = `/${mountPrefix}${relPosix ? `/${relPosix}` : ''}`;
    const items = visible
      .map((item) => {
        const href = encodeURIComponent(item.name) + (item.isDir ? '/' : '');
        const label = escapeHtml(item.name + (item.isDir ? '/' : ''));
        return `<li><a href="${href}">${label}</a></li>`;
      })
      .join('\n');
    return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1><ul>${items}</ul></body></html>`;
  }
}

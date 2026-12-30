import { constants, existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildUploadPreviewFields,
  classifySingleFilePreviewKind,
  extractBundleIdFromUrl,
  extractUploadStoredNameFromUrl,
  isDownloadableUploadAttachment,
  resolveAttachmentCapabilities,
  resolveAttachmentKind,
  type BotTurnAttachment,
  type BotTurnRequestedEvent,
  type BubaiClient,
  type MessageAttachment,
  type ResolvedAttachmentCapabilities,
} from '@bubai/chat-client';
import { detectUploadMimeType } from './static-serve.js';

export {
  buildUploadPreviewFields,
  classifySingleFilePreviewKind,
  extractBundleIdFromUrl,
  extractUploadStoredNameFromUrl,
  isDownloadableUploadAttachment,
  resolveAttachmentCapabilities,
  resolveAttachmentKind,
  type ResolvedAttachmentCapabilities,
};

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ATTACHMENTS = 16;
const DOWNLOAD_MAX_ATTEMPTS = 3;
const DOWNLOAD_RETRY_BASE_MS = 250;
export const DEFAULT_ATTACHMENT_STORE_MAX_AGE_MS = 14 * 24 * 3600 * 1000;

export {
  rewriteInlineMarkdownImageUrls,
  type InlineImageAttachmentLike,
} from './inline-markdown-images.js';

export type LocalArtifact = { path: string; name?: string; mimeType?: string };
export type SkippedTurnInput = { attachment: BotTurnAttachment; reason: string };
export type TurnFiles = {
  root: string;
  inputs: string[];
  inputPathsByAttachmentKey?: Record<string, string>;
  skippedInputs?: SkippedTurnInput[];
  output: string;
  artifacts: LocalArtifact[];
};

function recordAttachmentInputPath(
  map: Record<string, string>,
  attachment: Pick<MessageAttachment, 'id' | 'url'>,
  localPath: string,
): void {
  if (attachment.id) map[attachment.id] = localPath;
  if (attachment.url) map[attachment.url] = localPath;
}

class AttachmentLimitError extends Error {}

function isRetryableDownloadError(error: unknown): boolean {
  if (error instanceof AttachmentLimitError) return false;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500;
  return true;
}

function sanitizeStoreSegment(segment: string): string {
  const cleaned = segment.trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.length > 128) {
    return createHash('sha256').update(segment).digest('hex').slice(0, 32);
  }
  return cleaned;
}

export function safeAttachmentFilename(name: string): string {
  const base = path.basename(name || 'file').replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_');
  const trimmed = base.slice(-120).replace(/^\.+$/, '');
  return trimmed || 'file';
}

export function attachmentStoreMessageDir(stateDir: string, channelId: string, messageId: string): string {
  return path.join(
    stateDir,
    'attachments',
    sanitizeStoreSegment(channelId),
    sanitizeStoreSegment(messageId),
  );
}

export function attachmentStoreFilePath(
  stateDir: string,
  channelId: string,
  messageId: string,
  index: number,
  name: string,
): string {
  return path.join(
    attachmentStoreMessageDir(stateDir, channelId, messageId),
    String(index),
    safeAttachmentFilename(name),
  );
}

export function legacyAttachmentStoreFilePath(
  stateDir: string,
  channelId: string,
  messageId: string,
  index: number,
  name: string,
): string {
  return path.join(
    attachmentStoreMessageDir(stateDir, channelId, messageId),
    `${index}-${safeAttachmentFilename(name)}`,
  );
}

function validSourceIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function resolveCachedAttachmentPaths(
  stateDir: string | undefined,
  channelId: string,
  messageId: string | undefined,
  attachments: readonly BotTurnAttachment[] | undefined,
): Array<{ attachment: BotTurnAttachment; localPath?: string }> {
  if (!attachments?.length) return [];
  return attachments.map((attachment, index) => {
    if (!stateDir || !messageId || !isDownloadableUploadAttachment(attachment)) return { attachment };
    const effectiveIndex = validSourceIndex(attachment.sourceIndex) ?? index;
    const candidates = [
      attachmentStoreFilePath(stateDir, channelId, messageId, effectiveIndex, attachment.name),
      legacyAttachmentStoreFilePath(stateDir, channelId, messageId, effectiveIndex, attachment.name),
    ];
    for (const candidate of candidates) {
      try {
        if (existsSync(candidate)) {
          const st = statSync(candidate);
          if (st.isFile() && attachment.size > 0 && st.size === attachment.size) {
            return { attachment, localPath: candidate };
          }
        }
      } catch {
        // Ignore stat errors and treat as cache miss.
      }
    }
    return { attachment };
  });
}

async function downloadSingleAttachmentAtomic(params: {
  target: string;
  legacyTarget?: string;
  turnId: string;
  sourceMessageId: string;
  attachment: MessageAttachment;
  remainingBytes: number;
  sdk: Pick<BubaiClient, 'downloadTurnAttachment'>;
  signal: AbortSignal;
  retryBaseMs: number;
}): Promise<{ path: string; bytes: number; reused: boolean }> {
  const { target, legacyTarget, turnId, sourceMessageId, attachment, remainingBytes, sdk, signal, retryBaseMs } = params;
  if (attachment.size > remainingBytes) {
    throw new AttachmentLimitError('Input attachments exceed 64 MiB');
  }

  // Reuse an already-persisted file when its byte size matches the attachment metadata.
  const reuseCandidates = legacyTarget && legacyTarget !== target ? [target, legacyTarget] : [target];
  for (const candidate of reuseCandidates) {
    try {
      const existing = await stat(candidate);
      if (existing.isFile() && attachment.size >= 0 && existing.size === attachment.size) {
        return { path: candidate, bytes: existing.size, reused: true };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Proceed to next candidate or fresh download.
      }
    }
  }

  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  let bytesWritten = 0;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    bytesWritten = 0;
    const tmpTarget = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      const stream = await sdk.downloadTurnAttachment(turnId, sourceMessageId, attachment, signal);
      const handle = await open(tmpTarget, 'wx', 0o600);
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesWritten += value.length;
          if (bytesWritten > remainingBytes) {
            throw new AttachmentLimitError('Input attachments exceed 64 MiB');
          }
          await handle.writeFile(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        await handle.close();
      }
      await rename(tmpTarget, target);
      break;
    } catch (err) {
      await rm(tmpTarget, { force: true }).catch(() => {});
      if (attempt + 1 >= DOWNLOAD_MAX_ATTEMPTS || signal.aborted || !isRetryableDownloadError(err)) {
        throw err;
      }
      if (retryBaseMs > 0) {
        await delay(retryBaseMs * 2 ** attempt, undefined, { signal });
      }
    }
  }
  return { path: target, bytes: bytesWritten, reused: false };
}

export async function downloadMessageAttachmentsToStore(params: {
  stateDir: string;
  channelId: string;
  messageId: string;
  turnId: string;
  attachments: readonly BotTurnAttachment[];
  sdk: Pick<BubaiClient, 'downloadTurnAttachment'>;
  signal: AbortSignal;
  retryBaseMs?: number;
  bestEffort?: boolean;
}): Promise<Array<BotTurnAttachment & { localPath: string }>> {
  const { stateDir, channelId, messageId, turnId, attachments, sdk, signal, bestEffort } = params;
  const retryBaseMs = params.retryBaseMs ?? DOWNLOAD_RETRY_BASE_MS;
  const downloadableCount = attachments.filter((item) => isDownloadableUploadAttachment(item)).length;
  if (downloadableCount > MAX_ATTACHMENTS) {
    throw new AttachmentLimitError('Too many input attachments');
  }
  let remaining = MAX_BYTES;
  const results: Array<BotTurnAttachment & { localPath: string }> = [];
  for (let i = 0; i < attachments.length; i += 1) {
    const item = attachments[i]!;
    if (!isDownloadableUploadAttachment(item)) continue;
    const effectiveIndex = validSourceIndex(item.sourceIndex) ?? i;
    const target = attachmentStoreFilePath(stateDir, channelId, messageId, effectiveIndex, item.name);
    const legacyTarget = legacyAttachmentStoreFilePath(stateDir, channelId, messageId, effectiveIndex, item.name);
    try {
      const downloaded = await downloadSingleAttachmentAtomic({
        target,
        legacyTarget,
        turnId,
        sourceMessageId: messageId,
        attachment: item,
        remainingBytes: remaining,
        sdk,
        signal,
        retryBaseMs,
      });
      remaining -= downloaded.bytes;
      results.push({ ...item, localPath: downloaded.path });
    } catch (err) {
      if (signal.aborted || !bestEffort) throw err;
      console.warn(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: 'bridge.message_attachment_download_skipped',
          channelId,
          messageId,
          attachmentId: item.id,
          attachmentName: item.name,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
  return results;
}

export async function persistOutputArtifactsToStore(params: {
  stateDir: string;
  channelId: string;
  messageId: string;
  files: ReadonlyArray<{ name: string; localPath?: string; bytes?: Uint8Array }>;
}): Promise<string[]> {
  const { stateDir, channelId, messageId, files } = params;
  if (!stateDir || !files.length) return [];
  const persisted: string[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const item = files[i]!;
    const target = attachmentStoreFilePath(stateDir, channelId, messageId, i, item.name);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const tmpTarget = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      if (item.bytes) {
        await writeFile(tmpTarget, item.bytes, { flag: 'wx', mode: 0o600 });
      } else if (item.localPath) {
        await copyFile(item.localPath, tmpTarget);
      } else {
        continue;
      }
      await rename(tmpTarget, target);
      persisted.push(target);
    } catch {
      await rm(tmpTarget, { force: true }).catch(() => {});
    }
  }
  return persisted;
}

export async function pruneAttachmentStore(
  stateDir: string,
  maxAgeMs = DEFAULT_ATTACHMENT_STORE_MAX_AGE_MS,
  now = Date.now(),
): Promise<{ scannedDirs: number; removedDirs: number }> {
  const root = path.join(stateDir, 'attachments');
  let channelEntries;
  try {
    channelEntries = await readdir(root, { withFileTypes: true });
  } catch {
    return { scannedDirs: 0, removedDirs: 0 };
  }

  let scannedDirs = 0;
  let removedDirs = 0;

  for (const chEntry of channelEntries) {
    if (!chEntry.isDirectory()) continue;
    const chDir = path.join(root, chEntry.name);
    let msgEntries;
    try {
      msgEntries = await readdir(chDir, { withFileTypes: true });
    } catch {
      continue;
    }

    let remainingInChannel = 0;
    for (const msgEntry of msgEntries) {
      if (!msgEntry.isDirectory()) {
        remainingInChannel += 1;
        continue;
      }
      scannedDirs += 1;
      const msgDir = path.join(chDir, msgEntry.name);
      try {
        const dirStat = await stat(msgDir);
        let latestMtimeMs = dirStat.mtimeMs;
        const inner = await readdir(msgDir, { withFileTypes: true }).catch(() => []);
        for (const entry of inner) {
          const entryPath = path.join(msgDir, entry.name);
          const entryStat = await stat(entryPath).catch(() => null);
          if (entryStat && entryStat.mtimeMs > latestMtimeMs) {
            latestMtimeMs = entryStat.mtimeMs;
          }
          if (entry.isDirectory()) {
            const nested = await readdir(entryPath, { withFileTypes: true }).catch(() => []);
            for (const child of nested) {
              const childStat = await stat(path.join(entryPath, child.name)).catch(() => null);
              if (childStat && childStat.mtimeMs > latestMtimeMs) {
                latestMtimeMs = childStat.mtimeMs;
              }
            }
          }
        }
        if (now - latestMtimeMs > maxAgeMs) {
          await rm(msgDir, { recursive: true, force: true });
          removedDirs += 1;
        } else {
          remainingInChannel += 1;
        }
      } catch {
        remainingInChannel += 1;
      }
    }

    if (remainingInChannel === 0) {
      await rm(chDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return { scannedDirs, removedDirs };
}

export async function downloadEventAttachmentsToStore(params: {
  event: BotTurnRequestedEvent;
  sdk: Pick<BubaiClient, 'downloadTurnAttachment'>;
  signal: AbortSignal;
  stateDir: string;
  retryBaseMs?: number;
}): Promise<string[]> {
  const { event, sdk, signal, stateDir } = params;
  const retryBaseMs = params.retryBaseMs ?? DOWNLOAD_RETRY_BASE_MS;
  const inputs = event.triggerMessage.attachments ?? [];
  if (!inputs.length) return [];
  const downloadableCount = inputs.filter((item) => isDownloadableUploadAttachment(item)).length;
  if (downloadableCount === 0) return [];
  if (downloadableCount > MAX_ATTACHMENTS) throw new AttachmentLimitError('Too many input attachments');

  let remaining = MAX_BYTES;
  const perSourceCounters = new Map<string, number>();
  const replyToId = event.triggerMessage.replyTo?.id;
  const replyToAttachments = event.triggerMessage.replyTo?.attachments;
  const historyAttachmentsByMsgId = new Map<string, readonly BotTurnAttachment[]>();
  for (const h of event.history ?? []) {
    if (h.id && h.attachments?.length && !historyAttachmentsByMsgId.has(h.id)) {
      historyAttachmentsByMsgId.set(h.id, h.attachments);
    }
  }

  const paths: string[] = [];
  for (let index = 0; index < inputs.length; index += 1) {
    const item = inputs[index]!;
    const ownerMessageId = item.sourceMessageId || event.triggerMessage.id;
    let ownerIndex: number | undefined = validSourceIndex(item.sourceIndex);
    if (ownerIndex === undefined && ownerMessageId === replyToId && replyToAttachments?.length) {
      const itemKey = item.id || item.url;
      if (itemKey) {
        const foundIdx = replyToAttachments.findIndex((att) => (att.id || att.url) === itemKey);
        if (foundIdx >= 0) ownerIndex = foundIdx;
      }
    }
    if (ownerIndex === undefined) {
      const historyAtts = historyAttachmentsByMsgId.get(ownerMessageId);
      const itemKey = item.id || item.url;
      if (historyAtts?.length && itemKey) {
        const foundIdx = historyAtts.findIndex((att) => (att.id || att.url) === itemKey);
        if (foundIdx >= 0) ownerIndex = foundIdx;
      }
    }
    if (ownerIndex === undefined) {
      ownerIndex = perSourceCounters.get(ownerMessageId) ?? 0;
      perSourceCounters.set(ownerMessageId, ownerIndex + 1);
    } else {
      const next = perSourceCounters.get(ownerMessageId) ?? 0;
      if (ownerIndex >= next) perSourceCounters.set(ownerMessageId, ownerIndex + 1);
    }
    if (!isDownloadableUploadAttachment(item)) continue;
    const target = attachmentStoreFilePath(stateDir, event.channel.id, ownerMessageId, ownerIndex, item.name);
    const legacyTarget = legacyAttachmentStoreFilePath(stateDir, event.channel.id, ownerMessageId, ownerIndex, item.name);
    const isInherited = ownerMessageId !== event.triggerMessage.id;
    try {
      const downloaded = await downloadSingleAttachmentAtomic({
        target,
        legacyTarget,
        turnId: event.replyTarget.messageId,
        sourceMessageId: ownerMessageId,
        attachment: item,
        remainingBytes: remaining,
        sdk,
        signal,
        retryBaseMs,
      });
      remaining -= downloaded.bytes;
      paths.push(downloaded.path);
    } catch (err) {
      if (signal.aborted || !isInherited) throw err;
      console.warn(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: 'bridge.inherited_attachment_download_skipped',
          channelId: event.channel.id,
          turnId: event.replyTarget.messageId,
          sourceMessageId: ownerMessageId,
          attachmentId: item.id,
          attachmentName: item.name,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
  return paths;
}

export async function withTurnFiles<T>(
  event: BotTurnRequestedEvent,
  sdk: Pick<BubaiClient, 'downloadTurnAttachment'>,
  signal: AbortSignal,
  run: (files: TurnFiles) => Promise<T>,
  options?: { retryBaseMs?: number; stateDir?: string; preloadedInputPaths?: readonly string[] },
): Promise<T> {
  const root = await mkdtemp(path.join(tmpdir(), 'bub-turn-'));
  const retryBaseMs = options?.retryBaseMs ?? DOWNLOAD_RETRY_BASE_MS;
  const stateDir = options?.stateDir;
  try {
    const inputPathsByAttachmentKey: Record<string, string> = {};
    const skippedInputs: SkippedTurnInput[] = [];
    const files: TurnFiles = {
      root,
      inputs: [],
      inputPathsByAttachmentKey,
      skippedInputs,
      output: path.join(root, 'output'),
      artifacts: [],
    };
    await mkdir(files.output);
    const inputs = event.triggerMessage.attachments ?? [];
    const downloadableInputs = inputs.filter((item) => isDownloadableUploadAttachment(item));
    if (options?.preloadedInputPaths?.length) {
      const validPreloaded: string[] = [];
      for (const localPath of options.preloadedInputPaths) {
        try {
          const info = await stat(localPath);
          if (info.isFile()) validPreloaded.push(localPath);
        } catch {
          // Ignore missing preloaded paths; remaining attachments will fall back below if needed.
        }
      }
      const expectedCount = downloadableInputs.length;
      if (
        validPreloaded.length === options.preloadedInputPaths.length &&
        validPreloaded.length >= expectedCount
      ) {
        files.inputs.push(...validPreloaded);
        if (validPreloaded.length === downloadableInputs.length) {
          for (let i = 0; i < downloadableInputs.length; i += 1) {
            recordAttachmentInputPath(inputPathsByAttachmentKey, downloadableInputs[i]!, validPreloaded[i]!);
          }
        }
        return await run(files);
      }
    }
    let remaining = MAX_BYTES;
    if (downloadableInputs.length > MAX_ATTACHMENTS) throw new AttachmentLimitError('Too many input attachments');
    const perSourceCounters = new Map<string, number>();
    const replyToId = event.triggerMessage.replyTo?.id;
    const replyToAttachments = event.triggerMessage.replyTo?.attachments;
    const historyAttachmentsByMsgId = new Map<string, readonly BotTurnAttachment[]>();
    for (const h of event.history ?? []) {
      if (h.id && h.attachments?.length && !historyAttachmentsByMsgId.has(h.id)) {
        historyAttachmentsByMsgId.set(h.id, h.attachments);
      }
    }
    for (let index = 0; index < inputs.length; index += 1) {
      const item = inputs[index]!;
      const ownerMessageId = item.sourceMessageId || event.triggerMessage.id;
      let ownerIndex: number | undefined = validSourceIndex(item.sourceIndex);
      if (ownerIndex === undefined && ownerMessageId === replyToId && replyToAttachments?.length) {
        const itemKey = item.id || item.url;
        if (itemKey) {
          const foundIdx = replyToAttachments.findIndex((att) => (att.id || att.url) === itemKey);
          if (foundIdx >= 0) {
            ownerIndex = foundIdx;
          }
        }
      }
      if (ownerIndex === undefined) {
        const historyAtts = historyAttachmentsByMsgId.get(ownerMessageId);
        const itemKey = item.id || item.url;
        if (historyAtts?.length && itemKey) {
          const foundIdx = historyAtts.findIndex((att) => (att.id || att.url) === itemKey);
          if (foundIdx >= 0) {
            ownerIndex = foundIdx;
          }
        }
      }
      if (ownerIndex === undefined) {
        ownerIndex = perSourceCounters.get(ownerMessageId) ?? 0;
        perSourceCounters.set(ownerMessageId, ownerIndex + 1);
      } else {
        const next = perSourceCounters.get(ownerMessageId) ?? 0;
        if (ownerIndex >= next) {
          perSourceCounters.set(ownerMessageId, ownerIndex + 1);
        }
      }
      if (!isDownloadableUploadAttachment(item)) continue;
      const target = stateDir
        ? attachmentStoreFilePath(stateDir, event.channel.id, ownerMessageId, ownerIndex, item.name)
        : path.join(root, String(index), safeAttachmentFilename(item.name));
      const legacyTarget = stateDir
        ? legacyAttachmentStoreFilePath(stateDir, event.channel.id, ownerMessageId, ownerIndex, item.name)
        : undefined;
      const isInherited = ownerMessageId !== event.triggerMessage.id;
      try {
        const downloaded = await downloadSingleAttachmentAtomic({
          target,
          legacyTarget,
          turnId: event.replyTarget.messageId,
          sourceMessageId: ownerMessageId,
          attachment: item,
          remainingBytes: remaining,
          sdk,
          signal,
          retryBaseMs,
        });
        remaining -= downloaded.bytes;
        files.inputs.push(downloaded.path);
        recordAttachmentInputPath(inputPathsByAttachmentKey, item, downloaded.path);
      } catch (err) {
        if (signal.aborted || !isInherited) throw err;
        const reason = err instanceof Error ? err.message : String(err);
        skippedInputs.push({ attachment: item, reason });
        console.warn(
          JSON.stringify({
            ts: new Date().toISOString(),
            event: 'bridge.inherited_attachment_download_skipped',
            channelId: event.channel.id,
            turnId: event.replyTarget.messageId,
            sourceMessageId: ownerMessageId,
            attachmentId: item.id,
            attachmentName: item.name,
            error: reason,
          }),
        );
      }
    }
    return await run(files);
  } finally {
    // Only remove per-turn temporary workspace (including output dir).
    // Persisted inbound attachments under <stateDir>/attachments/... are NEVER deleted here.
    await rm(root, { recursive: true, force: true });
  }
}

export async function readArtifact(files: TurnFiles, artifact: LocalArtifact, limit = MAX_BYTES) {
  const source = await realpath(path.resolve(files.output, artifact.path));
  const output = path.join(await realpath(files.root), 'output');
  if (!source.startsWith(output + path.sep)) throw new Error('Artifact must be in the turn output directory');
  const fd = await open(
    source,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const statInfo = await fd.stat();
    if (!statInfo.isFile() || statInfo.nlink !== 1 || statInfo.size > limit)
      throw new Error('Invalid artifact or size limit exceeded');
    const bytes = Buffer.alloc(statInfo.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('Artifact changed during upload');
      offset += bytesRead;
    }
    const explicitMime = artifact.mimeType?.trim();
    const resolvedMime =
      explicitMime && explicitMime.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream'
        ? explicitMime
        : detectUploadMimeType(artifact.name || source);
    return new File([bytes], path.basename(artifact.name || source), {
      type: resolvedMime,
    });
  } finally {
    await fd.close();
  }
}

export interface UploadedArtifactResult {
  attachment: MessageAttachment;
  localPath: string;
}

export interface FailedArtifactResult {
  path: string;
  error: string;
}

export interface BestEffortUploadResult {
  uploaded: UploadedArtifactResult[];
  failed: FailedArtifactResult[];
}

export async function uploadArtifactsBestEffort(
  files: TurnFiles,
  sdk: Pick<BubaiClient, 'uploadFile'>,
  turnId: string,
  signal: AbortSignal,
): Promise<BestEffortUploadResult> {
  const uploaded: UploadedArtifactResult[] = [];
  const failed: FailedArtifactResult[] = [];
  let remaining = MAX_BYTES;
  for (const artifact of files.artifacts) {
    signal.throwIfAborted();
    try {
      const file = await readArtifact(files, artifact, remaining);
      const data = new FormData();
      data.set('file', file);
      let attachment: MessageAttachment | undefined;
      for (let attempt = 0; ; attempt++) {
        try {
          attachment = await sdk.uploadFile(data, { turnId, signal });
          break;
        } catch (err) {
          if (attempt >= 2 || signal.aborted) throw err;
        }
      }
      remaining -= file.size;
      uploaded.push({
        attachment,
        localPath: path.resolve(files.output, artifact.path),
      });
    } catch (err) {
      if (signal.aborted) throw err;
      failed.push({
        path: artifact.name || artifact.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { uploaded, failed };
}

export async function uploadArtifacts(
  files: TurnFiles,
  sdk: Pick<BubaiClient, 'uploadFile'>,
  turnId: string,
  signal: AbortSignal,
) {
  const uploaded: MessageAttachment[] = [];
  let remaining = MAX_BYTES;
  for (const artifact of files.artifacts) {
    signal.throwIfAborted();
    const file = await readArtifact(files, artifact, remaining);
    remaining -= file.size;
    const data = new FormData();
    data.set('file', file);
    for (let attempt = 0; ; attempt++) {
      try {
        uploaded.push(await sdk.uploadFile(data, { turnId, signal }));
        break;
      } catch (err) {
        if (attempt >= 2 || signal.aborted) throw err;
      }
    }
  }
  return uploaded;
}

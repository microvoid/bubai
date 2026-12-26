import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { MessageAttachment } from '@bubai/chat-client';
import { writeJson } from './state-file.js';

export type TurnSendPostKind = 'progress' | 'auxiliary' | 'final';

export interface TurnSendLedgerFinalRecord {
  fingerprint: string;
  messageId: string;
  deliveredAtMs: number;
  content?: string;
  attachments?: MessageAttachment[];
  persistedOutputPaths?: string[];
}

export interface TurnSendLedgerPostRecord {
  kind: TurnSendPostKind;
  messageId: string;
  ts: number;
  fingerprint?: string;
  inPlace?: boolean;
}

export interface TurnSendLedgerEntry {
  turnId: string;
  updatedAtMs: number;
  final?: TurnSendLedgerFinalRecord;
  posts: TurnSendLedgerPostRecord[];
  stagedAttachments?: MessageAttachment[];
}

export const DEFAULT_LEDGER_TTL_MS = 7 * 24 * 3600 * 1000;
const SAFE_TURN_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

function safeTurnFilename(turnId: string): string {
  const trimmed = turnId.trim();
  if (SAFE_TURN_ID_RE.test(trimmed) && trimmed !== '.' && trimmed !== '..') {
    return `${trimmed}.json`;
  }
  return `${createHash('sha256').update(trimmed).digest('hex')}.json`;
}

export function computeMessageFingerprint(input: {
  content: string;
  attachments?: readonly Pick<MessageAttachment, 'id' | 'name' | 'size'>[];
}): string {
  const normalizedAttachments = (input.attachments ?? []).map((a) => ({
    id: a.id ?? '',
    name: a.name ?? '',
    size: a.size ?? 0,
  }));
  return createHash('sha256')
    .update(JSON.stringify({ content: input.content.trim(), attachments: normalizedAttachments }))
    .digest('hex');
}

function isLedgerEntry(value: unknown): value is TurnSendLedgerEntry {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Partial<TurnSendLedgerEntry>;
  return (
    typeof rec.turnId === 'string' &&
    rec.turnId.length > 0 &&
    typeof rec.updatedAtMs === 'number' &&
    Array.isArray(rec.posts)
  );
}

export interface TurnSendLedger {
  readonly dir: string;
  fileFor(turnId: string): string;
  get(turnId: string): TurnSendLedgerEntry | undefined;
  hasFinal(turnId: string): boolean;
  getFinal(turnId: string): TurnSendLedgerFinalRecord | undefined;
  getPostedMessageIds(turnId: string): string[];
  getStagedAttachments(turnId: string): MessageAttachment[];
  stageAttachment(turnId: string, attachment: MessageAttachment): TurnSendLedgerEntry;
  consumeStagedAttachments(turnId: string): MessageAttachment[];
  recordPost(turnId: string, post: TurnSendLedgerPostRecord): TurnSendLedgerEntry;
  recordFinal(turnId: string, record: TurnSendLedgerFinalRecord): TurnSendLedgerEntry;
  prune(maxAgeMs?: number, now?: number): Promise<number>;
}

export function openTurnSendLedger(stateDir: string): TurnSendLedger {
  const dir = path.join(stateDir, 'turn-send-ledger');
  const fileFor = (turnId: string) => path.join(dir, safeTurnFilename(turnId));

  function read(turnId: string): TurnSendLedgerEntry | undefined {
    const file = fileFor(turnId);
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (isLedgerEntry(parsed) && parsed.turnId === turnId) {
        return parsed;
      }
      return undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return undefined;
    }
  }

  function save(entry: TurnSendLedgerEntry): TurnSendLedgerEntry {
    writeJson(fileFor(entry.turnId), entry);
    return entry;
  }

  return {
    dir,
    fileFor,
    get(turnId: string) {
      return read(turnId);
    },
    hasFinal(turnId: string) {
      return Boolean(read(turnId)?.final);
    },
    getFinal(turnId: string) {
      return read(turnId)?.final;
    },
    getPostedMessageIds(turnId: string) {
      const entry = read(turnId);
      if (!entry) return [];
      const seen = new Set<string>();
      const out: string[] = [];
      for (const post of entry.posts) {
        if (post.messageId && !seen.has(post.messageId)) {
          seen.add(post.messageId);
          out.push(post.messageId);
        }
      }
      if (entry.final?.messageId && !seen.has(entry.final.messageId)) {
        seen.add(entry.final.messageId);
        out.push(entry.final.messageId);
      }
      return out;
    },
    getStagedAttachments(turnId: string) {
      const entry = read(turnId);
      return Array.isArray(entry?.stagedAttachments) ? [...entry.stagedAttachments] : [];
    },
    stageAttachment(turnId: string, attachment: MessageAttachment) {
      const existing = read(turnId);
      const staged = Array.isArray(existing?.stagedAttachments)
        ? existing.stagedAttachments.filter((item) => item.url !== attachment.url)
        : [];
      staged.push(attachment);
      return save({
        turnId,
        updatedAtMs: Date.now(),
        ...(existing?.final ? { final: existing.final } : {}),
        posts: existing ? [...existing.posts] : [],
        stagedAttachments: staged,
      });
    },
    consumeStagedAttachments(turnId: string) {
      const existing = read(turnId);
      const staged = Array.isArray(existing?.stagedAttachments) ? [...existing.stagedAttachments] : [];
      if (!existing || staged.length === 0) return [];
      save({
        turnId,
        updatedAtMs: Date.now(),
        ...(existing.final ? { final: existing.final } : {}),
        posts: [...existing.posts],
      });
      return staged;
    },
    recordPost(turnId: string, post: TurnSendLedgerPostRecord) {
      const existing = read(turnId);
      const posts = existing ? [...existing.posts] : [];
      const isDuplicate =
        post.kind === 'progress'
          ? Boolean(
              post.fingerprint &&
                posts.some((p) => p.kind === 'progress' && p.fingerprint === post.fingerprint),
            )
          : posts.some((p) => p.kind === post.kind && p.messageId === post.messageId);
      if (!isDuplicate) {
        posts.push(post);
      }
      return save({
        turnId,
        updatedAtMs: Date.now(),
        ...(existing?.final ? { final: existing.final } : {}),
        posts,
        ...(existing?.stagedAttachments?.length ? { stagedAttachments: existing.stagedAttachments } : {}),
      });
    },
    recordFinal(turnId: string, record: TurnSendLedgerFinalRecord) {
      const existing = read(turnId);
      const posts = existing ? [...existing.posts] : [];
      if (!posts.some((p) => p.kind === 'final' && p.messageId === record.messageId)) {
        posts.push({
          kind: 'final',
          messageId: record.messageId,
          ts: record.deliveredAtMs,
          fingerprint: record.fingerprint,
        });
      }
      return save({
        turnId,
        updatedAtMs: Date.now(),
        final: record,
        posts,
      });
    },
    async prune(maxAgeMs = DEFAULT_LEDGER_TTL_MS, now = Date.now()): Promise<number> {
      if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return 0;
      let entries: fs.Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        return 0;
      }
      let removed = 0;
      for (const item of entries) {
        if (!item.isFile() || !item.name.endsWith('.json')) continue;
        const fullPath = path.join(dir, item.name);
        try {
          let ageTimestamp: number | undefined;
          try {
            const parsed: unknown = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
            if (isLedgerEntry(parsed)) {
              ageTimestamp = parsed.updatedAtMs;
            }
          } catch {
            // Fall back to mtime for corrupted files.
          }
          if (ageTimestamp === undefined) {
            const st = await stat(fullPath);
            ageTimestamp = st.mtimeMs;
          }
          if (now - ageTimestamp > maxAgeMs) {
            await rm(fullPath, { force: true });
            removed += 1;
          }
        } catch {
          // Best-effort pruning.
        }
      }
      return removed;
    },
  };
}

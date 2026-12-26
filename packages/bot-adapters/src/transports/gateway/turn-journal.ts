import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { writeJson } from './state-file.js';
import type { TriggerRequest } from '../../runtimes/botmux/client/index.js';
import type { BotTurnRequestedEvent, BubaiClient } from '@bubai/chat-client';

export type TurnJournal = ReturnType<typeof openTurnJournal>;
export type TurnCompletion = Parameters<BubaiClient['completeBotTurn']>[1];

export interface CoalescedInboxEntry {
  turnId: string;
  triggerMessage: BotTurnRequestedEvent['triggerMessage'];
  localInputPaths: string[];
  arrivedAt: number;
}

export function coalescedInboxMessageId(bindingKey: string): string {
  return `coalesced-inbox:${createHash('sha256').update(bindingKey).digest('hex').slice(0, 24)}`;
}

export type PendingTurn = {
  messageId: string;
  agentId: string;
  bindingKey: string;
  ownerPid?: number;
  handedOff?: boolean;
  deadline?: number;
  timeoutMs?: number;
  createdAt?: number;
} & (
  | { stage: 'dispatch'; request: TriggerRequest }
  | { stage: 'poll'; sessionId: string; triggerId: string; acceptedAt: number }
  | { stage: 'pi' }
  | { stage: 'direct' }
  | {
      stage: 'coalesced_inbox';
      ownerTurnId?: string;
      baseEvent: BotTurnRequestedEvent;
      items: CoalescedInboxEntry[];
    }
  | { stage: 'deliver'; completion: TurnCompletion }
);

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isPendingTurn(value: unknown): value is PendingTurn {
  if (!value || typeof value !== 'object') return false;
  const turn = value as PendingTurn;
  if (typeof turn.messageId !== 'string' || typeof turn.agentId !== 'string' ||
      typeof turn.bindingKey !== 'string' ||
      (turn.ownerPid !== undefined && (!Number.isInteger(turn.ownerPid) || turn.ownerPid <= 0)) ||
      (turn.handedOff !== undefined && typeof turn.handedOff !== 'boolean') ||
      (turn.deadline !== undefined && !Number.isFinite(turn.deadline)) ||
      (turn.timeoutMs !== undefined && !Number.isFinite(turn.timeoutMs)) ||
      (turn.createdAt !== undefined && !Number.isFinite(turn.createdAt))) return false;
  switch (turn.stage) {
    case 'pi':
    case 'direct': return true;
    case 'dispatch':
      return turn.request?.target?.kind === 'turn' && turn.request.source?.type === 'headless' &&
        typeof turn.request.target.botId === 'string' && turn.request.envelope?.trusted === false;
    case 'poll':
      return typeof turn.sessionId === 'string' && typeof turn.triggerId === 'string' &&
        Number.isFinite(turn.acceptedAt);
    case 'coalesced_inbox':
      return (
        Boolean(turn.baseEvent && typeof turn.baseEvent === 'object') &&
        typeof turn.baseEvent.botId === 'string' &&
        typeof turn.baseEvent.channel?.id === 'string' &&
        typeof turn.baseEvent.replyTarget?.messageId === 'string' &&
        Array.isArray(turn.items) &&
        turn.items.length > 0 &&
        turn.items.every(
          (item) =>
            Boolean(item && typeof item === 'object') &&
            typeof item.turnId === 'string' &&
            typeof item.triggerMessage?.id === 'string' &&
            typeof item.triggerMessage?.content === 'string' &&
            Array.isArray(item.localInputPaths) &&
            item.localInputPaths.every((p) => typeof p === 'string') &&
            Number.isFinite(item.arrivedAt),
        )
      );
    case 'deliver':
      return typeof turn.completion?.content === 'string' &&
        ['completed', 'failed', 'interrupted', 'timeout', 'dispatch_failed'].includes(turn.completion.status);
    default:
      return false;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function isOwnedByAnotherLiveProcess(turn: PendingTurn, selfPid = process.pid): boolean {
  if (turn.handedOff) return false;
  return typeof turn.ownerPid === 'number' && turn.ownerPid !== selfPid && isPidAlive(turn.ownerPid);
}

export function openTurnJournal(serverUrl: string, backendId: string, stateDir: string) {
  const scope = hash(JSON.stringify([serverUrl, backendId]));
  const dir = path.join(stateDir, 'bridge-turns', scope);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = (messageId: string) => path.join(dir, `${hash(messageId)}.json`);

  function read(file: string): PendingTurn | undefined {
    try {
      const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (isPendingTurn(value) && file === filename(value.messageId)) return value;
      console.error(`Invalid pending bridge turn ${path.basename(file)}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') console.error(`Could not read pending bridge turn ${path.basename(file)} (${code || 'invalid JSON'})`);
    }
  }

  return {
    get(messageId: string) {
      return read(filename(messageId));
    },
    list() {
      return readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => read(path.join(dir, name)))
        .filter((turn): turn is PendingTurn => turn != null);
    },
    save(turn: PendingTurn) {
      if (turn.handedOff) {
        const { ownerPid: _ignored, ...rest } = turn;
        writeJson(filename(turn.messageId), { ...rest, handedOff: true });
        return;
      }
      writeJson(filename(turn.messageId), { ...turn, ownerPid: turn.ownerPid ?? process.pid });
    },
    remove(messageId: string) {
      rmSync(filename(messageId), { force: true });
    },
  };
}

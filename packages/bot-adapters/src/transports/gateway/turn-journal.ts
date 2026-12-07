import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { writeJson } from './state-file.js';
import type { TriggerRequest } from '../../runtimes/botmux/client/index.js';
import type { BubaiClient } from '@buzz-botmux/chat-client';

export type TurnJournal = ReturnType<typeof openTurnJournal>;
export type TurnCompletion = Parameters<BubaiClient['completeBotTurn']>[1];

export type PendingTurn = {
  messageId: string;
  agentId: string;
  bindingKey: string;
  ownerPid?: number;
  deadline?: number;
  timeoutMs?: number;
  createdAt?: number;
} & (
  | { stage: 'dispatch'; request: TriggerRequest }
  | { stage: 'poll'; sessionId: string; triggerId: string; acceptedAt: number }
  | { stage: 'pi' }
  | { stage: 'direct' }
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
      writeJson(filename(turn.messageId), { ...turn, ownerPid: turn.ownerPid ?? process.pid });
    },
    remove(messageId: string) {
      rmSync(filename(messageId), { force: true });
    },
  };
}

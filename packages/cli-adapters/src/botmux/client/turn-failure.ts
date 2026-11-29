import { readFile } from 'node:fs/promises';
import { matchesBotmuxHeadlessRequest, type BotmuxHeadlessTurn } from './headless-request.js';
import { listRecentCodexRollouts } from '../progress/codex.js';
import type { TriggerResponse } from './trigger-types.js';

const CODEX_FAILED = 'codex_app_turn_failed';
const USAGE_LIMIT_EXCEEDED = 'usage_limit_exceeded';
const CODEX_FAILURE_MESSAGE = 'Codex 未能完成这次任务，暂时没有更具体的错误信息。';
const CODEX_QUOTA_MESSAGE = 'Codex 使用额度已用完。请在额度重置后重试，或换一个可用的 Agent。';

export interface LocalCodexTurn extends BotmuxHeadlessTurn {
  createdAt: Date;
  roots?: { codex?: string };
}

/** Render the exact machine messages saved by older bridges without changing the stored rows. */
export function formatLegacyBotmuxTurnFailure(content: string): string {
  switch (content.trim()) {
    case `worker reported terminal failure: ${CODEX_FAILED}`:
      return CODEX_FAILURE_MESSAGE;
    case `worker reported terminal failure: ${USAGE_LIMIT_EXCEEDED}`:
      return CODEX_QUOTA_MESSAGE;
    default:
      return content;
  }
}

function readCodexRolloutFailure(log: string, turn: LocalCodexTurn): { usageLimit: boolean } | undefined {
  const started = new Set<string>();
  let matchedTurnId: string | undefined;
  let terminalCount = 0;
  let usageLimit = false;

  for (const line of log.split('\n')) {
    if (!line.includes('"event_msg"') && !line.includes('"session_meta"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = entry?.payload;
    if (entry?.type === 'session_meta' && payload?.source?.subagent !== undefined) return undefined;
    if (entry?.type !== 'event_msg' || typeof payload?.turn_id !== 'string') continue;
    const turnId: string = payload.turn_id;

    if (payload.type === 'task_started') started.add(turnId);
    if (payload.type === 'item_completed' && payload.item?.type === 'UserMessage' &&
      started.has(turnId) && Array.isArray(payload.item.content)) {
      const text = payload.item.content.map((part: { text?: string } | null) => part?.text ?? '').join('\n');
      if (!matchesBotmuxHeadlessRequest(text, turn)) continue;
      if (matchedTurnId !== undefined && matchedTurnId !== turnId) return { usageLimit: false };
      matchedTurnId = turnId;
    }
    if (turnId === matchedTurnId && (payload.type === 'task_complete' || payload.type === 'turn_aborted')) {
      terminalCount += 1;
      usageLimit = payload.type === 'task_complete' && payload.error?.codex_error_info === USAGE_LIMIT_EXCEEDED;
    }
  }
  return matchedTurnId !== undefined ? { usageLimit: terminalCount === 1 && usageLimit } : undefined;
}

async function hasCodexUsageLimit(turn: LocalCodexTurn): Promise<boolean> {
  let matched: { usageLimit: boolean } | undefined;
  for (const file of await listRecentCodexRollouts(turn.createdAt, turn.roots?.codex)) {
    try {
      const log = await readFile(file.path, 'utf8');
      if (!log.includes(turn.triggerId)) continue;
      const failure = readCodexRolloutFailure(log, turn);
      if (!failure) continue;
      if (matched) return false;
      matched = failure;
    } catch {
      // A missing or unreadable rollout leaves the original failure unclassified.
    }
  }
  return matched?.usageLimit === true;
}

export async function describeBotmuxTurnFailure(result: TriggerResponse, localCodexTurn?: LocalCodexTurn): Promise<string> {
  if (result.terminalErrorCode === USAGE_LIMIT_EXCEEDED) return CODEX_QUOTA_MESSAGE;

  const error = result.error?.trim();
  if (result.terminalErrorCode === CODEX_FAILED ||
    (!result.terminalErrorCode && error === `worker reported terminal failure: ${CODEX_FAILED}`)) {
    if (localCodexTurn && await hasCodexUsageLimit(localCodexTurn)) return CODEX_QUOTA_MESSAGE;
    return CODEX_FAILURE_MESSAGE;
  }
  return error ? formatLegacyBotmuxTurnFailure(error) : '未能获取本轮回复';
}

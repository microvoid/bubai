import type { MessageCardStatus } from '@buzz-botmux/db';

export type TurnReactionMode = 'all' | 'async_push' | 'off';

export interface TurnReactionConfig {
  mode: TurnReactionMode;
  workingEmoji: string;
  doneEmoji: string;
  failedEmoji: string;
}

export type TurnReactionTerminalStatus =
  | Exclude<MessageCardStatus, 'running' | 'waiting_approval'>
  | 'disconnected';

export const DEFAULT_TURN_REACTION_WORKING_EMOJI = '👀';
export const DEFAULT_TURN_REACTION_DONE_EMOJI = '✅';
export const DEFAULT_TURN_REACTION_FAILED_EMOJI = '';

function parseMode(raw: string | undefined): TurnReactionMode {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return 'all';
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'none') {
    return 'off';
  }
  if (normalized === 'async_push' || normalized === 'async-push' || normalized === 'async') {
    return 'async_push';
  }
  return 'all';
}

function parseEmoji(raw: string | undefined, fallback: string): string {
  if (raw === undefined) return fallback;
  return raw.trim();
}

export function parseTurnReactionConfig(
  env: Record<string, string | undefined> = process.env,
): TurnReactionConfig {
  return {
    mode: parseMode(env.BUBAI_TURN_REACTIONS),
    workingEmoji: parseEmoji(env.BUBAI_TURN_REACTION_WORKING_EMOJI, DEFAULT_TURN_REACTION_WORKING_EMOJI),
    doneEmoji: parseEmoji(env.BUBAI_TURN_REACTION_DONE_EMOJI, DEFAULT_TURN_REACTION_DONE_EMOJI),
    failedEmoji: parseEmoji(env.BUBAI_TURN_REACTION_FAILED_EMOJI, DEFAULT_TURN_REACTION_FAILED_EMOJI),
  };
}

export function shouldApplyTurnReaction(
  config: TurnReactionConfig,
  context: { useAsyncPush: boolean },
): boolean {
  if (config.mode === 'off') return false;
  if (config.mode === 'async_push') return context.useAsyncPush;
  return true;
}

export interface TurnReactionTransition {
  removeEmoji?: string;
  addEmoji?: string;
}

export function resolveWorkingTurnReaction(
  config: TurnReactionConfig,
  context: { useAsyncPush: boolean },
): TurnReactionTransition | null {
  if (!shouldApplyTurnReaction(config, context)) return null;
  if (!config.workingEmoji) return null;
  return { addEmoji: config.workingEmoji };
}

export function resolveSettledTurnReaction(
  config: TurnReactionConfig,
  status: TurnReactionTerminalStatus,
  context: { useAsyncPush: boolean },
): TurnReactionTransition | null {
  if (!shouldApplyTurnReaction(config, context)) return null;
  const removeEmoji = config.workingEmoji || undefined;
  const addEmoji =
    status === 'completed'
      ? config.doneEmoji || undefined
      : config.failedEmoji || undefined;
  if (!removeEmoji && !addEmoji) return null;
  if (removeEmoji && addEmoji && removeEmoji === addEmoji) {
    return { addEmoji };
  }
  return {
    ...(removeEmoji ? { removeEmoji } : {}),
    ...(addEmoji ? { addEmoji } : {}),
  };
}

import type { BotmuxPendingAsk } from './types.js';

export function isPermissionAskFor(
  ask: BotmuxPendingAsk,
  userId: string,
  channelId: string,
  threadId?: string | null,
): boolean {
  return !!ask.permissionOwnerId && ask.permissionOwnerId === userId &&
    !!channelId && ask.channelId === channelId && (ask.threadId ?? null) === (threadId ?? null);
}

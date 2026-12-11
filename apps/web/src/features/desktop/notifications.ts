import type { BotmuxPendingAsk, BotmuxSession } from '@bubai/chat-client';
import type { ChatMessage } from '../messages/types';
import type { DesktopNotificationRequest } from '../../shared/desktop-bridge';

import {
  getChannelDisplayTitle,
  type ChannelAutoTitleStatus,
  type ChannelTranslateFn,
} from '../channel-navigation/channel-display';
import { buildWorkspaceUrl } from '../channel-navigation/workspace-route';

export function desktopRoute(channelId: string, messageId?: string): string {
  return buildWorkspaceUrl('messages', channelId, messageId);
}

export function messageAlert(
  message: ChatMessage,
  channel: {
    id: string;
    name: string;
    kind?: string;
    topic?: string;
    autoTitleStatus?: ChannelAutoTitleStatus;
    muted?: boolean;
    archived?: boolean;
  } | undefined,
  viewer: { userId: string; enabled: boolean; focused: boolean; mentioned: boolean },
  senderName?: string,
  t?: ChannelTranslateFn,
): DesktopNotificationRequest | null {
  if (!viewer.enabled || viewer.focused || message.senderId === viewer.userId ||
      !channel || channel.muted || channel.archived ||
      (channel.kind !== 'dm' && !viewer.mentioned) || message.card?.status === 'running') return null;
  const label = getChannelDisplayTitle(channel, t);
  return {
    title: `${senderName || message.senderId} · ${label}`,
    body: message.content.trim().slice(0, 120) || 'Sent an attachment',
    route: desktopRoute(message.channelId, message.id),
  };
}

export function approvalAlerts(
  asks: BotmuxPendingAsk[],
  sessions: BotmuxSession[],
  userId: string,
  channelIds: Set<string>,
): Array<DesktopNotificationRequest & { id: string }> {
  return asks.flatMap(ask => {
    if (ask.permissionOwnerId && ask.permissionOwnerId !== userId) return [];
    const channelId = ask.channelId || sessions.find(s => s.sessionId === ask.sessionId)?.channelId;
    if (!channelId || !channelIds.has(channelId)) return [];
    return [{
      id: ask.askId,
      title: `${ask.botName || 'Agent'} · Approval needed`,
      body: (ask.title || ask.prompt || 'Open BubAI to review this request.').slice(0, 120),
      route: desktopRoute(channelId, ask.threadId),
    }];
  });
}

/** Bound replay protection across reconnects and repeated approval snapshots. */
export class AlertHistory {
  private readonly seen = new Set<string>();
  take(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    if (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value!);
    return true;
  }
}

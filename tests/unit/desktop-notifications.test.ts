import { describe, expect, test } from 'bun:test';
import { AlertHistory, approvalAlerts, desktopRoute, messageAlert } from '../../apps/web/src/features/desktop/notifications';

const message = { id: 'reply', channelId: 'general', threadId: 'root', senderId: 'agent', senderRole: 'agent' as const, content: '@Reader hi', createdAt: 1 };
const channel = { id: 'general', name: 'general', kind: 'channel' };
const viewer = { userId: 'reader', enabled: true, focused: false, mentioned: true };

describe('desktop alerts', () => {
  test('only alerts for background mentions or direct messages', () => {
    expect(messageAlert(message, channel, viewer)?.route).toBe('/channel/general?message=reply');
    expect(messageAlert(message, channel, { ...viewer, mentioned: false })).toBeNull();
    expect(messageAlert(message, { ...channel, kind: 'dm' }, { ...viewer, mentioned: false })).not.toBeNull();
    for (const patch of [{ focused: true }, { enabled: false }, { userId: 'agent' }])
      expect(messageAlert(message, channel, { ...viewer, ...patch })).toBeNull();
    expect(messageAlert(message, { ...channel, muted: true }, viewer)).toBeNull();
    expect(messageAlert(message, { ...channel, archived: true }, viewer)).toBeNull();
    expect(messageAlert(message, undefined, viewer)).toBeNull();
    expect(messageAlert({ ...message, card: { title: '', status: 'running' } }, channel, viewer)).toBeNull();
    expect(
      messageAlert(
        message,
        { ...channel, name: 'untitled-a1b2c3d4', autoTitleStatus: 'untitled' },
        viewer,
        'Agent',
      )?.title,
    ).toBe('Agent · Untitled channel');
  });

  test('approval routing checks owner and visible channels, including legacy sessions', () => {
    const asks = [
      { askId: 'mine', larkAppId: 'bot', permissionOwnerId: 'reader', channelId: 'general', threadId: 'root' },
      { askId: 'other', larkAppId: 'bot', permissionOwnerId: 'someone-else', channelId: 'general' },
      { askId: 'hidden', larkAppId: 'bot', channelId: 'private' },
      { askId: 'legacy', larkAppId: 'bot', sessionId: 'session' },
    ];
    const result = approvalAlerts(asks, [{ sessionId: 'session', channelId: 'general' }], 'reader', new Set(['general']));
    expect(result.map(alert => alert.id)).toEqual(['mine', 'legacy']);
    expect(result[0]?.route).toBe('/channel/general?message=root');
  });

  test('encodes route identifiers and suppresses replayed events', () => {
    const encoded = desktopRoute('channel&other', 'message#x');
    const parsed = new URL(encoded, 'https://bubai.app');
    expect(decodeURIComponent(parsed.pathname.replace('/channel/', ''))).toBe('channel&other');
    expect(parsed.searchParams.get('message')).toBe('message#x');
    const history = new AlertHistory();
    expect(history.take('message:1')).toBe(true);
    expect(history.take('message:1')).toBe(false);
    expect(history.take('ask:1')).toBe(true);
  });
});

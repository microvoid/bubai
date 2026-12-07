import { describe, expect, test } from 'bun:test';
import {
  buildChannelLink,
  buildMessageLink,
  buildWorkspaceUrl,
  parseRouteString,
  parseWorkspaceRoute,
} from '../../apps/web/src/features/channel-navigation/workspace-route';

describe('workspace-route', () => {
  test('builds canonical path-based URLs', () => {
    expect(buildWorkspaceUrl('messages', '19a5de54-ea25-4a8d-90bd-9239c6565d87')).toBe(
      '/channel/19a5de54-ea25-4a8d-90bd-9239c6565d87',
    );
    expect(buildWorkspaceUrl('messages', 'general', 'msg-42')).toBe('/channel/general?message=msg-42');
    expect(buildWorkspaceUrl('messages', 'channel&other', 'msg#1')).toBe(
      '/channel/channel%26other?message=msg%231',
    );
    expect(buildWorkspaceUrl('messages')).toBe('/');
    expect(buildWorkspaceUrl('agents')).toBe('/agents');
    expect(buildWorkspaceUrl('agents', 'general', undefined, 'agent-claude')).toBe(
      '/agents/agent-claude',
    );
    expect(buildWorkspaceUrl('workshop', 'general')).toBe('/workshop');
    expect(buildWorkspaceUrl('activity', 'general')).toBe('/activity');
  });

  test('builds shareable channel and message links', () => {
    expect(buildChannelLink('ch-1', 'https://bubai.app')).toBe('https://bubai.app/channel/ch-1');
    expect(buildMessageLink('ch-1', 'm-2', 'https://bubai.app')).toBe(
      'https://bubai.app/channel/ch-1?message=m-2',
    );
  });

  test('parses path-based routes', () => {
    expect(parseWorkspaceRoute({ pathname: '/', search: '' })).toEqual({
      page: 'messages',
      channelId: null,
      messageId: null,
      agentId: null,
    });
    expect(parseWorkspaceRoute({ pathname: '/channel/abc-123', search: '' })).toEqual({
      page: 'messages',
      channelId: 'abc-123',
      messageId: null,
      agentId: null,
    });
    expect(
      parseWorkspaceRoute({ pathname: '/channel/abc-123/', search: '?message=m-1' }),
    ).toEqual({
      page: 'messages',
      channelId: 'abc-123',
      messageId: 'm-1',
      agentId: null,
    });
    expect(parseWorkspaceRoute({ pathname: '/agents', search: '' })).toEqual({
      page: 'agents',
      channelId: null,
      messageId: null,
      agentId: null,
    });
    expect(parseWorkspaceRoute({ pathname: '/agents/agent-claude', search: '' })).toEqual({
      page: 'agents',
      channelId: null,
      messageId: null,
      agentId: 'agent-claude',
    });
    expect(parseWorkspaceRoute({ pathname: '/workshop', search: '' })).toEqual({
      page: 'workshop',
      channelId: null,
      messageId: null,
      agentId: null,
    });
    expect(parseWorkspaceRoute({ pathname: '/activity', search: '' })).toEqual({
      page: 'activity',
      channelId: null,
      messageId: null,
      agentId: null,
    });
  });

  test('parses route strings for desktop deep links and notifications', () => {
    expect(parseRouteString('/channel/other?message=other-3')).toEqual({
      page: 'messages',
      channelId: 'other',
      messageId: 'other-3',
      agentId: null,
    });
    expect(parseRouteString('/agents')).toEqual({
      page: 'agents',
      channelId: null,
      messageId: null,
      agentId: null,
    });
    expect(parseRouteString('#channel=other&message=other-3')).toBeNull();
    expect(parseRouteString('https://evil.test')).toBeNull();
  });
});

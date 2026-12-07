import { describe, expect, test } from 'bun:test';
import {
  isHomePathname,
  isLoginPathname,
  normalizeHomePathname,
  WORKSPACE_ENTRY_PATH,
} from '../../apps/web/src/features/home/home-route';
import { parseWorkspaceRoute } from '../../apps/web/src/features/channel-navigation/workspace-route';

describe('home-route', () => {
  test('identifies root home path', () => {
    expect(isHomePathname('/')).toBe(true);
    expect(isHomePathname('///')).toBe(true);
    expect(isHomePathname('')).toBe(true);
    expect(isHomePathname('/channel/general')).toBe(false);
    expect(isHomePathname('/login')).toBe(false);
    expect(isHomePathname('/app')).toBe(false);
  });

  test('identifies login path', () => {
    expect(isLoginPathname('/login')).toBe(true);
    expect(isLoginPathname('/login/')).toBe(true);
    expect(isLoginPathname('/')).toBe(false);
    expect(isLoginPathname('/channel/login')).toBe(false);
  });

  test('normalizes pathnames and maps /app into workspace message entry', () => {
    expect(normalizeHomePathname('/app/')).toBe(WORKSPACE_ENTRY_PATH);
    expect(parseWorkspaceRoute({ pathname: WORKSPACE_ENTRY_PATH, search: '' })).toEqual({
      page: 'messages',
      channelId: null,
      messageId: null,
      agentId: null,
    });
  });
});

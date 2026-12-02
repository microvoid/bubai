import { describe, expect, it } from 'bun:test';
import { normalizeServerUrl } from '../../apps/web/src/features/auth/server-url';

describe('desktop server URLs', () => {
  it('canonicalizes HTTP origins for credential isolation', () => {
    expect(normalizeServerUrl(' HTTPS://BUBAI.APP:443/ ')).toBe('https://bubai.app');
    expect(normalizeServerUrl('http://localhost:4000/')).toBe('http://localhost:4000');
  });
  it('rejects URLs that could hide credentials or change API paths', () => {
    for (const value of ['https://', 'file:///tmp', 'https://user:secret@bubai.app', 'https://bubai.app/api', 'https://bubai.app?token=x', 'https://bubai.app/#channel=x']) {
      expect(() => normalizeServerUrl(value)).toThrow();
    }
  });
});

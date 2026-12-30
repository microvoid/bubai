import { beforeAll, describe, expect, mock, test } from 'bun:test';

const openedUrls: string[] = [];

let resolveStaticPreviewSource: typeof import('./attachments').resolveStaticPreviewSource;
let exchangeStaticPreviewLink: typeof import('./attachments').exchangeStaticPreviewLink;
let openAttachment: typeof import('./attachments').openAttachment;

beforeAll(async () => {
  mock.module('@/i18n', () => ({
    mobileI18n: {
      t: (_key: string, opts?: string | { defaultValue?: string; status?: number }) =>
        typeof opts === 'string'
          ? opts
          : String(opts?.defaultValue ?? _key).replace('{status}', String(opts?.status ?? '')),
    },
  }));
  mock.module('expo-file-system', () => ({
    cacheDirectory: 'file:///tmp/',
    getInfoAsync: async () => ({ exists: false }),
    makeDirectoryAsync: async () => {},
    downloadAsync: async () => ({ status: 200 }),
    deleteAsync: async () => {},
    moveAsync: async () => {},
  }));
  mock.module('expo-sharing', () => ({
    shareAsync: async () => {},
  }));
  mock.module('react-native', () => ({
    Linking: {
      openURL: async (url: string) => {
        openedUrls.push(url);
      },
    },
  }));

  const mod = await import('./attachments');
  resolveStaticPreviewSource = mod.resolveStaticPreviewSource;
  exchangeStaticPreviewLink = mod.exchangeStaticPreviewLink;
  openAttachment = mod.openAttachment;
});

describe('mobile static preview exchange', () => {
  test('resolveStaticPreviewSource attaches Bearer auth only for same-server /api/static/* paths', () => {
    const privateRes = resolveStaticPreviewSource(
      '/api/static/bundle/b1/index.html',
      'https://bubai.app',
      'tok_secret_123',
    );
    expect(privateRes).toEqual({
      uri: 'https://bubai.app/api/static/bundle/b1/index.html',
      headers: { Authorization: 'Bearer tok_secret_123' },
    });

    const externalRes = resolveStaticPreviewSource(
      'https://example.com/api/static/bundle/b1/index.html',
      'https://bubai.app',
      'tok_secret_123',
    );
    expect(externalRes).toEqual({
      uri: 'https://example.com/api/static/bundle/b1/index.html',
      headers: undefined,
    });
  });

  test('exchangeStaticPreviewLink exchanges ?format=json with Bearer token for isolated ticket URL', async () => {
    const seen: Array<{ url: string; auth?: string }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), auth: headers.get('Authorization') ?? undefined });
      return Response.json({
        ok: true,
        url: 'https://static.bubai.app/b/b1/index.html?_bt=ticket-xyz',
        isolated: true,
      });
    }) as typeof fetch;

    const exchanged = await exchangeStaticPreviewLink(
      'https://bubai.app',
      '/api/static/bundle/b1/index.html',
      'tok_mobile_1',
      mockFetch,
    );

    expect(exchanged).toBe('https://static.bubai.app/b/b1/index.html?_bt=ticket-xyz');
    expect(seen).toEqual([
      {
        url: 'https://bubai.app/api/static/bundle/b1/index.html?format=json',
        auth: 'Bearer tok_mobile_1',
      },
    ]);
  });

  test('openAttachment exchanges authenticated bundle ticket URL before opening browser', async () => {
    openedUrls.length = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({
        ok: true,
        url: 'https://static.bubai.app/b/b1/index.html?_bt=mob-ticket',
        isolated: true,
      })) as unknown as typeof fetch;
    try {
      await openAttachment(
        'https://bubai.app',
        {
          id: 'b1',
          name: '极限揉库王',
          mimeType: 'text/html',
          size: 1024,
          url: '/api/static/bundle/b1/index.html',
          kind: 'bundle',
          previewUrl: '/api/static/bundle/b1/index.html',
          previewKind: 'static-site',
          staticMeta: { bundleId: 'b1', mode: 'hosted_snapshot' },
        },
        'tok_mobile_2',
      );
      expect(openedUrls).toEqual(['https://static.bubai.app/b/b1/index.html?_bt=mob-ticket']);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('exchangeStaticPreviewLink rejects non-200 HTTP errors and unsafe javascript: URLs', async () => {
    const failFetch = (async () => new Response('Forbidden', { status: 403 })) as typeof fetch;
    await expect(
      exchangeStaticPreviewLink('https://bubai.app', '/api/static/bundle/b1/index.html', 'tok', failFetch),
    ).rejects.toThrow(/403/);

    const xssFetch = (async () => Response.json({ ok: true, url: 'javascript:alert(1)' })) as typeof fetch;
    await expect(
      exchangeStaticPreviewLink('https://bubai.app', '/api/static/bundle/b1/index.html', 'tok', xssFetch),
    ).rejects.toThrow();
  });
});

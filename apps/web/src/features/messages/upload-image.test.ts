import { afterEach, describe, expect, test } from 'bun:test';
import {
  exchangeStaticPreviewUrl,
  resolveStaticOpenEndpoint,
  StaticPreviewHttpError,
} from './upload-image';

const originalFetch = globalThis.fetch;
const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

describe('exchangeStaticPreviewUrl', () => {
  test('resolves relative /__static/u/... preview URLs against openEndpoint origin (fixes Tauri desktop tauri://localhost)', async () => {
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'tauri://localhost' },
    };
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          url: '/__static/u/token-123/%E6%8B%8D%E7%82%B9.html?embed=1',
          isolated: false,
          expiresInSec: 600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    const result = await exchangeStaticPreviewUrl(
      'https://bubai.app/api/static/upload/abc-%E6%8B%8D%E7%82%B9.html',
      undefined,
      { embed: true },
    );
    expect(result.isolated).toBe(false);
    expect(result.url).toBe('https://bubai.app/__static/u/token-123/%E6%8B%8D%E7%82%B9.html?embed=1');
  });

  test('preserves absolute isolated static origin URLs', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          url: 'https://static.bubai.app/u/token-456/demo.html?embed=1',
          isolated: true,
          expiresInSec: 600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    const result = await exchangeStaticPreviewUrl(
      'https://bubai.app/api/static/upload/abc-demo.html',
      undefined,
      { embed: true },
    );
    expect(result.isolated).toBe(true);
    expect(result.url).toBe('https://static.bubai.app/u/token-456/demo.html?embed=1');
  });

  test('rejects unsafe non-http(s) URLs from preview exchange response', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          url: 'javascript:alert(1)',
          isolated: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    await expect(
      exchangeStaticPreviewUrl('https://bubai.app/api/static/upload/abc-demo.html'),
    ).rejects.toBeInstanceOf(StaticPreviewHttpError);
  });

  test('resolves hosted snapshot /api/static/bundle/... endpoints cleanly', () => {
    expect(
      resolveStaticOpenEndpoint(
        { url: '/api/static/bundle/11111111-1111-4111-8111-111111111111/index.html' },
        'https://bubai.app',
      ),
    ).toBe('https://bubai.app/api/static/bundle/11111111-1111-4111-8111-111111111111/index.html');
  });

  test('resolves unified single-file uploads with explicit kind/downloadUrl/previewUrl cleanly', () => {
    expect(
      resolveStaticOpenEndpoint(
        {
          kind: 'file',
          url: '/api/uploads/org/u1-report.html',
          downloadUrl: '/api/uploads/org/u1-report.html',
          previewUrl: '/api/static/upload/u1-report.html',
          previewKind: 'static-file',
        },
        'https://bubai.app',
      ),
    ).toBe('https://bubai.app/api/static/upload/u1-report.html');
  });
});

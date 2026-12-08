import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { TelemetryConfigService } from '../../config/telemetry-config.service.js';
import { PosthogPayloadDecoder } from './posthog-payload.decoder.js';

function createDecoder() {
  const config = new TelemetryConfigService({
    TELEMETRY_POSTHOG_API_KEYS: 'phc_test_key_1,phc_test_key_2',
  });
  return new PosthogPayloadDecoder(config);
}

describe('PosthogPayloadDecoder', () => {
  it('decodes compression=gzip-js raw gzip binary and filters blocked events', async () => {
    const decoder = createDecoder();
    const body = zlib.gzipSync(
      Buffer.from(
        JSON.stringify([
          {
            event: 'message_sent',
            distinct_id: 'usr_1',
            properties: { token: 'phc_test_key_1', has_attachments: true, attachment_count: 1 },
          },
          {
            event: '$autocapture',
            distinct_id: 'usr_1',
            properties: { token: 'phc_test_key_1' },
          },
          {
            event: '$dead_click',
            distinct_id: 'usr_1',
            properties: { token: 'phc_test_key_1' },
          },
        ]),
        'utf8',
      ),
    );

    const decoded = await decoder.decode({
      rawBody: body,
      contentType: 'text/plain',
      query: { compression: 'gzip-js' },
    });

    expect(decoded.apiKey).toBe('phc_test_key_1');
    expect(decoded.events).toHaveLength(1);
    expect(decoded.events[0]?.event).toBe('message_sent');
    expect(decoded.events[0]?.properties?.token).toBeUndefined();
    expect(decoded.droppedBlockedCount).toBe(2);
  });

  it('decodes compression=base64 and form-urlencoded data= payloads', async () => {
    const decoder = createDecoder();
    const json = JSON.stringify({
      api_key: 'phc_test_key_2',
      event: '$pageview',
      distinct_id: 'usr_2',
      properties: { $current_url: 'https://bubai.app/c/general' },
    });

    const base64Decoded = await decoder.decode({
      rawBody: Buffer.from(Buffer.from(json, 'utf8').toString('base64'), 'utf8'),
      contentType: 'text/plain',
      query: { compression: 'base64' },
    });
    expect(base64Decoded.events).toHaveLength(1);
    expect(base64Decoded.events[0]?.event).toBe('$pageview');

    const formBody = new URLSearchParams({
      data: Buffer.from(json, 'utf8').toString('base64'),
    }).toString();
    const formDecoded = await decoder.decode({
      rawBody: Buffer.from(formBody, 'utf8'),
      contentType: 'application/x-www-form-urlencoded',
      query: {},
    });
    expect(formDecoded.events).toHaveLength(1);
    expect(formDecoded.events[0]?.distinct_id).toBe('usr_2');
  });

  it('rejects invalid api_key with 401 and batch > 50 with 400', async () => {
    const decoder = createDecoder();
    await expect(
      decoder.decode({
        rawBody: Buffer.from(
          JSON.stringify({ api_key: 'phc_wrong', event: 'app_opened', distinct_id: 'u1' }),
          'utf8',
        ),
        contentType: 'application/json',
        query: {},
      }),
    ).rejects.toMatchObject({ status: 401 });

    const oversizedBatch = Array.from({ length: 51 }, (_, idx) => ({
      event: 'app_opened',
      distinct_id: `u_${idx}`,
      properties: {},
    }));
    await expect(
      decoder.decode({
        rawBody: Buffer.from(
          JSON.stringify({ api_key: 'phc_test_key_1', batch: oversizedBatch }),
          'utf8',
        ),
        contentType: 'application/json',
        query: {},
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects gzip-js zip bombs exceeding 256 KB decompressed size with 413', async () => {
    const decoder = createDecoder();
    const huge = Buffer.alloc(400 * 1024, 'A');
    const zipped = zlib.gzipSync(huge);

    await expect(
      decoder.decode({
        rawBody: zipped,
        contentType: 'text/plain',
        query: { compression: 'gzip-js' },
      }),
    ).rejects.toMatchObject({ status: 413 });
  });

  it('authenticates Capture V1 gzipped batch via case-insensitive Authorization Bearer header', async () => {
    const decoder = createDecoder();
    const body = zlib.gzipSync(
      Buffer.from(
        JSON.stringify({
          created_at: '2026-12-08T00:00:00.000Z',
          batch: [
            {
              uuid: '11111111-2222-3333-4444-555555555555',
              event: 'cli_turn_completed',
              distinct_id: 'cli_user_1',
              properties: {
                $lib: 'bubai-cli',
                'bubai.turn_id': 'turn_cli_1',
              },
            },
          ],
        }),
        'utf8',
      ),
    );

    const decoded = await decoder.decode({
      rawBody: body,
      contentType: 'application/json',
      authorization: 'bearer phc_test_key_1',
      query: {},
    });

    expect(decoded.apiKey).toBe('phc_test_key_1');
    expect(decoded.events).toHaveLength(1);
    expect(decoded.events[0]).toMatchObject({
      uuid: '11111111-2222-3333-4444-555555555555',
      event: 'cli_turn_completed',
      distinct_id: 'cli_user_1',
      properties: {
        $lib: 'bubai-cli',
        'bubai.turn_id': 'turn_cli_1',
      },
    });
  });

  it('rejects missing or invalid Authorization Bearer token with 401', async () => {
    const decoder = createDecoder();
    const rawBody = Buffer.from(
      JSON.stringify({
        created_at: '2026-12-08T00:00:00.000Z',
        batch: [{ uuid: 'uuid-1', event: 'app_opened', distinct_id: 'u1', properties: {} }],
      }),
      'utf8',
    );

    await expect(
      decoder.decode({
        rawBody,
        contentType: 'application/json',
        query: {},
      }),
    ).rejects.toMatchObject({ status: 401 });

    await expect(
      decoder.decode({
        rawBody,
        contentType: 'application/json',
        authorization: 'Bearer phc_invalid_key',
        query: {},
      }),
    ).rejects.toMatchObject({ status: 401 });
  });
});

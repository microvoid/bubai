import { describe, expect, it } from 'vitest';
import { TelemetryConfigService } from '../config/telemetry-config.service.js';
import { R2ArtifactService } from '../storage/r2-artifact.service.js';
import { SymbolicateService } from './symbolicate.service.js';

// Real VLQ v3 SourceMap mapping generated line 1, col 10 (0-based) ->
// original source `../../src/features/chat/Composer.tsx`, line 142 (1-based), col 18 (0-based), name `handleSend`.
// VLQ encoding verification:
//   genCol = 10 -> 'U' (10 << 1 = 20 -> base64 index 20 = 'U')
//   sourceIdx = 0 -> 'A'
//   origLine = 141 (0-based, i.e., line 142 1-based): 141 << 1 = 282 = 0b100011010 -> low5=26|32=58 ('6'), high=8 ('I') => '6I'
//   origCol = 18 (0-based, i.e., col 19 1-based): 18 << 1 = 36 = 0b100100 -> low5=4|32=36 ('k'), high=1 ('B') => 'kB'
//   nameIdx = 0 -> 'A'
const REAL_V3_SOURCEMAP = JSON.stringify({
  version: 3,
  file: 'index-abc123.js',
  sources: ['../../src/features/chat/Composer.tsx'],
  names: ['handleSend'],
  mappings: 'UA6IkBA',
});

describe('SymbolicateService', () => {
  it('symbolicates minified JS frames using real @jridgewell/trace-mapping and caches TraceMap with invalidation', async () => {
    const config = new TelemetryConfigService({
      TELEMETRY_STORAGE_MODE: 'memory',
      S3_PREFIX: 'bubai',
    });
    const storage = new R2ArtifactService(config);
    const service = new SymbolicateService(storage);

    await storage.putSourceMap('bubai-web@0.1.17', 'assets/index-abc123.js.map', REAL_V3_SOURCEMAP);

    const event = {
      platform: 'javascript',
      release: 'bubai-web@0.1.17',
      exception: {
        values: [
          {
            type: 'TypeError',
            value: "Cannot read properties of undefined (reading 'id')",
            stacktrace: {
              frames: [
                {
                  filename: 'https://cdn.marktion.cn/bubai/public/web/assets/index-abc123.js',
                  abs_path: 'https://cdn.marktion.cn/bubai/public/web/assets/index-abc123.js',
                  function: 't',
                  lineno: 1,
                  colno: 11, // 1-based col 11 -> 0-based col 10
                  in_app: true,
                },
              ],
            },
          },
        ],
      },
    };

    const result = await service.symbolicate(event);
    expect(result.symbolicated).toBe(true);
    expect(result.resolvedFrames).toBe(1);

    const frame = result.event.exception?.values?.[0]?.stacktrace?.frames?.[0];
    expect(frame?.filename).toBe('src/features/chat/Composer.tsx');
    expect(frame?.abs_path).toBe('src/features/chat/Composer.tsx');
    expect(frame?.lineno).toBe(142);
    expect(frame?.colno).toBe(19);
    expect(frame?.function).toBe('handleSend');
    expect(service.getCacheSize()).toBe(1);

    // Invalidating clears cached entry cleanly
    service.invalidate('bubai-web@0.1.17', 'assets/index-abc123.js.map');
    expect(service.getCacheSize()).toBe(0);
  });

  it('gracefully degrades when sourcemap is missing or platform is non-javascript', async () => {
    const config = new TelemetryConfigService({ TELEMETRY_STORAGE_MODE: 'memory' });
    const storage = new R2ArtifactService(config);
    const service = new SymbolicateService(storage);

    const missingMapEvent = {
      platform: 'javascript',
      release: 'bubai-web@9.9.9',
      exception: {
        values: [
          {
            type: 'Error',
            value: 'boom',
            stacktrace: {
              frames: [{ filename: 'assets/missing.js', lineno: 1, colno: 5 }],
            },
          },
        ],
      },
    };
    const res1 = await service.symbolicate(missingMapEvent);
    expect(res1.symbolicated).toBe(false);
    expect(res1.event.exception?.values?.[0]?.stacktrace?.frames?.[0]?.filename).toBe(
      'assets/missing.js',
    );

    const rustEvent = {
      platform: 'rust',
      release: 'bubai-desktop@0.1.17',
      exception: {
        values: [{ type: 'panic', value: 'thread panicked' }],
      },
    };
    const res2 = await service.symbolicate(rustEvent);
    expect(res2.symbolicated).toBe(false);
  });
});

import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  BotStaticChunkPayload,
  BotStaticEndPayload,
  BotStaticHeadPayload,
  BotStaticRequestEvent,
} from '@bubai/chat-client';
import {
  buildStaticServeTurnInstruction,
  initialCliInstructions,
} from '../../runtimes/cli/attachments.js';
import { BUILTIN_WORKSHOP_PLUGINS, validateWorkshopManifest } from '../../workshop/index.js';
import { enrichAttachmentWithStaticPreview } from './gateway.js';
import {
  deriveAllowedRoots,
  LocalStaticServeHandler,
  STATIC_SERVE_MAX_RAW_CHUNK_BYTES,
} from './static-serve.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createTempEnv() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-static-test-'));
  const stateDir = path.join(baseDir, '.bubai');
  const workDir = path.join(baseDir, 'workspace');
  const outsideDir = path.join(baseDir, 'outside');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ token: 'secret-token' }));
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP-SECRET-OUTSIDE');
  cleanups.push(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  return { baseDir, stateDir, workDir, outsideDir };
}

function collectStream() {
  let head: BotStaticHeadPayload | null = null;
  const chunks: BotStaticChunkPayload[] = [];
  let end: BotStaticEndPayload | null = null;
  const emitter = {
    sendHead(payload: BotStaticHeadPayload) {
      head = payload;
      return true;
    },
    sendChunk(payload: BotStaticChunkPayload) {
      chunks.push(payload);
      return true;
    },
    sendEnd(payload: BotStaticEndPayload) {
      end = payload;
      return true;
    },
  };
  return {
    emitter,
    result() {
      const body = Buffer.concat(chunks.map((c) => Buffer.from(c.data, 'base64')));
      return { head, chunks, end, body };
    },
  };
}

describe('LocalStaticServeHandler', () => {
  test('auto-derives bot_static_dir (writable, mkdir) and workspace (read-only) and merges custom roots', () => {
    const { stateDir, workDir, outsideDir } = createTempEnv();
    const roots = deriveAllowedRoots({
      stateDir,
      externalId: 'direct-codex-1',
      workingDir: workDir,
      configuredRoots: [{ id: 'reports', dir: outsideDir, writable: false }],
    });

    const outRoot = roots.find((r) => r.id === 'bot_static_dir');
    const wsRoot = roots.find((r) => r.id === 'workspace');
    const customRoot = roots.find((r) => r.id === 'reports');

    expect(outRoot).toBeDefined();
    expect(outRoot?.writable).toBe(true);
    expect(outRoot?.exists).toBe(true);
    expect(fs.existsSync(outRoot!.dir)).toBe(true);

    expect(wsRoot).toMatchObject({ id: 'workspace', dir: path.resolve(workDir), writable: false, exists: true });
    expect(customRoot).toMatchObject({ id: 'reports', dir: path.resolve(outsideDir), writable: false, exists: true });
  });

  test('applySyncedConfig rejects mounts outside allowedRoots with MOUNT_OUTSIDE_ALLOWED_ROOTS', () => {
    const { stateDir, workDir, outsideDir } = createTempEnv();
    // Symlink subpath inside workspace pointing outside
    fs.symlinkSync(outsideDir, path.join(workDir, 'escape-dir'));

    const handler = new LocalStaticServeHandler({
      stateDir,
      externalId: 'bot-1',
      workingDir: workDir,
    });

    const ack = handler.applySyncedConfig({
      type: 'bot.static.config.sync',
      requestId: 'req-sync-1',
      agentId: 'bot-1',
      installationId: 'inst-1',
      revision: 1,
      enabled: true,
      config: {
        mode: 'gateway_tunnel',
        mounts: [
          { prefix: 'out', rootId: 'bot_static_dir', readOnly: false, enabled: true },
          { prefix: 'workspace', rootId: 'workspace', readOnly: false, enabled: true }, // readOnly clamped true
          { prefix: 'etc', rootId: '/etc', readOnly: true, enabled: true },
          { prefix: 'trav', rootId: 'workspace', subpath: '../../outside', readOnly: true, enabled: true },
          { prefix: 'sym', rootId: 'workspace', subpath: 'escape-dir', readOnly: true, enabled: true },
        ],
      },
    });

    expect(ack.ok).toBe(true);
    expect(ack.appliedMounts.map((m) => ({ prefix: m.prefix, readOnly: m.readOnly }))).toEqual([
      { prefix: 'out', readOnly: false },
      { prefix: 'workspace', readOnly: true },
    ]);
    expect(ack.rejectedMounts).toHaveLength(3);
    for (const rej of ack.rejectedMounts ?? []) {
      expect(rej.code).toBe('MOUNT_OUTSIDE_ALLOWED_ROOTS');
    }
  });

  test('blocks path traversal, symlink escapes, hard blacklist, and default node_modules even when denyGlobs is empty', async () => {
    const { stateDir, workDir, outsideDir } = createTempEnv();

    // Populate sensitive files inside workspace
    fs.writeFileSync(path.join(workDir, '.env'), 'API_KEY=secret');
    fs.writeFileSync(path.join(workDir, '.env.production'), 'PROD_KEY=secret');
    fs.mkdirSync(path.join(workDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.git', 'config'), '[core]\n');
    fs.mkdirSync(path.join(workDir, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.ssh', 'id_rsa'), 'PRIVATE');
    fs.writeFileSync(path.join(workDir, 'id_ed25519'), 'PRIVATE');
    fs.writeFileSync(path.join(workDir, 'tls.key'), 'KEY');
    fs.writeFileSync(path.join(workDir, 'cert.pem'), 'CERT');
    fs.writeFileSync(path.join(workDir, '.npmrc'), '//registry/:_authToken=abc');
    fs.mkdirSync(path.join(workDir, '.bubai-local'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.bubai-local', 'config.json'), '{}');
    fs.mkdirSync(path.join(workDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;');
    fs.writeFileSync(path.join(workDir, 'safe.html'), '<h1>Safe</h1>');

    // Symlink escapes (leaf file & directory)
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(workDir, 'link-secret.txt'));
    fs.symlinkSync(outsideDir, path.join(workDir, 'link-dir'));
    fs.symlinkSync(path.join(stateDir, 'config.json'), path.join(workDir, 'bub-config.json'));

    const handler = new LocalStaticServeHandler({
      stateDir,
      externalId: 'bot-sec',
      workingDir: workDir,
    });
    handler.applySyncedConfig({
      type: 'bot.static.config.sync',
      requestId: 'sync-sec',
      agentId: 'bot-sec',
      installationId: 'inst-sec',
      revision: 1,
      enabled: true,
      config: {
        mode: 'gateway_tunnel',
        mounts: [{ prefix: 'workspace', rootId: 'workspace', readOnly: true, enabled: true }],
        security: { directoryListing: false, denyGlobs: [] }, // even empty denyGlobs cannot disable hard blacklist!
      },
    });

    const req = async (relPath: string) => {
      const col = collectStream();
      const evt: BotStaticRequestEvent = {
        type: 'bot.static.request',
        requestId: `r-${Math.random()}`,
        installationId: 'inst-sec',
        agentId: 'bot-sec',
        method: 'GET',
        mount: 'workspace',
        path: relPath,
      };
      await handler.handleRequest(evt, col.emitter);
      return col.result();
    };

    // Allowed safe file
    const ok = await req('safe.html');
    expect(ok.head?.status).toBe(200);
    expect(ok.body.toString('utf8')).toBe('<h1>Safe</h1>');

    // Traversal & encoded traversal & backslashes
    for (const bad of ['../outside/secret.txt', '%2e%2e/outside/secret.txt', 'a\\..\\secret.txt', 'foo\0bar']) {
      const res = await req(bad);
      expect(res.head?.status).toBeDefined();
      expect([400, 403]).toContain(res.head!.status);
    }

    // Symlink escapes
    for (const sym of ['link-secret.txt', 'link-dir/secret.txt', 'bub-config.json']) {
      const res = await req(sym);
      expect(res.head?.status).toBe(403);
    }

    // Hard blacklist (permanent!)
    for (const sensitive of [
      '.env',
      '.env.production',
      '.git/config',
      '.ssh/id_rsa',
      'id_ed25519',
      'tls.key',
      'cert.pem',
      '.npmrc',
      '.bubai-local/config.json',
    ]) {
      const res = await req(sensitive);
      expect(res.head?.status).toBe(403);
      expect(res.head?.code).toBe('FORBIDDEN_PATH');
    }

    // With default denyGlobs (omitted), node_modules is also blocked
    handler.applySyncedConfig({
      type: 'bot.static.config.sync',
      requestId: 'sync-sec-2',
      agentId: 'bot-sec',
      installationId: 'inst-sec',
      revision: 2,
      enabled: true,
      config: {
        mode: 'gateway_tunnel',
        mounts: [{ prefix: 'workspace', rootId: 'workspace', readOnly: true, enabled: true }],
      },
    });
    const nm = await req('node_modules/pkg/index.js');
    expect(nm.head?.status).toBe(403);
    expect(nm.head?.code).toBe('DENIED_BY_GLOB');
  });

  test('supports directory index.html resolution, Range 206/416, ETag 304, 413 size limit, multi-chunk streaming, and abort cleanup', async () => {
    const { stateDir, workDir } = createTempEnv();
    const handler = new LocalStaticServeHandler({
      stateDir,
      externalId: 'bot-stream',
      workingDir: workDir,
    });
    const outDir = handler.getAllowedRoots().find((r) => r.id === 'bot_static_dir')!.dir;
    fs.mkdirSync(path.join(outDir, 'site'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'site', 'index.html'), '<html>ok</html>');
    fs.mkdirSync(path.join(outDir, 'empty-dir'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'sample.txt'), '0123456789abcdef');

    // Multi-chunk file (> 2 chunks of 192 KiB = 500 KiB)
    const bigPayload = Buffer.alloc(500 * 1024, 0x41);
    bigPayload[0] = 0x5a;
    bigPayload[bigPayload.length - 1] = 0x59;
    fs.writeFileSync(path.join(outDir, 'big.bin'), bigPayload);

    handler.applySyncedConfig({
      type: 'bot.static.config.sync',
      requestId: 'sync-1',
      agentId: 'bot-stream',
      installationId: 'inst-stream',
      revision: 1,
      enabled: true,
      config: {
        mode: 'gateway_tunnel',
        mounts: [{ prefix: 'out', rootId: 'bot_static_dir', readOnly: false, enabled: true }],
        limits: { maxFileSizeBytes: 600 * 1024, maxConcurrentStreams: 4 },
      },
    });

    // Directory index.html
    const siteCol = collectStream();
    await handler.handleRequest(
      { type: 'bot.static.request', requestId: 'r-site', installationId: 'inst-stream', agentId: 'bot-stream', method: 'GET', mount: 'out', path: 'site/' },
      siteCol.emitter,
    );
    expect(siteCol.result().head?.status).toBe(200);
    expect(siteCol.result().body.toString('utf8')).toBe('<html>ok</html>');

    // Directory without index.html (directoryListing: false)
    const emptyCol = collectStream();
    await handler.handleRequest(
      { type: 'bot.static.request', requestId: 'r-empty', installationId: 'inst-stream', agentId: 'bot-stream', method: 'GET', mount: 'out', path: 'empty-dir/' },
      emptyCol.emitter,
    );
    expect(emptyCol.result().head?.status).toBe(404);
    expect(emptyCol.result().head?.code).toBe('INDEX_NOT_FOUND');

    // Range 206
    const rangeCol = collectStream();
    await handler.handleRequest(
      { type: 'bot.static.request', requestId: 'r-206', installationId: 'inst-stream', agentId: 'bot-stream', method: 'GET', mount: 'out', path: 'sample.txt', range: 'bytes=4-9' },
      rangeCol.emitter,
    );
    expect(rangeCol.result().head?.status).toBe(206);
    expect(rangeCol.result().head?.contentRange).toBe('bytes 4-9/16');
    expect(rangeCol.result().body.toString('utf8')).toBe('456789');

    // Range 416
    const badRangeCol = collectStream();
    await handler.handleRequest(
      { type: 'bot.static.request', requestId: 'r-416', installationId: 'inst-stream', agentId: 'bot-stream', method: 'GET', mount: 'out', path: 'sample.txt', range: 'bytes=100-200' },
      badRangeCol.emitter,
    );
    expect(badRangeCol.result().head?.status).toBe(416);
    expect(badRangeCol.result().head?.contentRange).toBe('bytes */16');

    // ETag 304
    const etag = rangeCol.result().head?.etag;
    expect(etag).toBeTruthy();
    const notModCol = collectStream();
    await handler.handleRequest(
      { type: 'bot.static.request', requestId: 'r-304', installationId: 'inst-stream', agentId: 'bot-stream', method: 'GET', mount: 'out', path: 'sample.txt', ifNoneMatch: etag },
      notModCol.emitter,
    );
    expect(notModCol.result().head?.status).toBe(304);
    expect(notModCol.result().chunks).toHaveLength(0);

    // Multi-chunk streaming (raw <= 192KB, base64 <= 256KB)
    const bigCol = collectStream();
    await handler.handleRequest(
      { type: 'bot.static.request', requestId: 'r-big', installationId: 'inst-stream', agentId: 'bot-stream', method: 'GET', mount: 'out', path: 'big.bin' },
      bigCol.emitter,
    );
    const bigRes = bigCol.result();
    expect(bigRes.head?.status).toBe(200);
    expect(bigRes.chunks.length).toBe(Math.ceil(bigPayload.length / STATIC_SERVE_MAX_RAW_CHUNK_BYTES));
    for (const chunk of bigRes.chunks) {
      expect(Buffer.byteLength(chunk.data, 'utf8')).toBeLessThanOrEqual(256 * 1024);
    }
    expect(bigRes.body.equals(bigPayload)).toBe(true);

    // Abort mid-stream stops immediately and releases active stream slot
    let abortedChunks = 0;
    await handler.handleRequest(
      { type: 'bot.static.request', requestId: 'r-abort', installationId: 'inst-stream', agentId: 'bot-stream', method: 'GET', mount: 'out', path: 'big.bin' },
      {
        sendHead: () => true,
        sendChunk: () => {
          abortedChunks += 1;
          handler.abortRequest('r-abort', 'client_closed');
          return true;
        },
        sendEnd: () => true,
      },
    );
    expect(abortedChunks).toBe(1);
    expect(handler.getActiveStreamCount()).toBe(0);

    // 413 Payload Too Large when limit is lowered below file size
    handler.applySyncedConfig({
      type: 'bot.static.config.sync',
      requestId: 'sync-small',
      agentId: 'bot-stream',
      installationId: 'inst-stream',
      revision: 2,
      enabled: true,
      config: {
        mode: 'gateway_tunnel',
        mounts: [{ prefix: 'out', rootId: 'bot_static_dir', readOnly: false, enabled: true }],
        limits: { maxFileSizeBytes: 100 * 1024 },
      },
    });
    const tooLargeCol = collectStream();
    await handler.handleRequest(
      { type: 'bot.static.request', requestId: 'r-413', installationId: 'inst-stream', agentId: 'bot-stream', method: 'GET', mount: 'out', path: 'big.bin' },
      tooLargeCol.emitter,
    );
    expect(tooLargeCol.result().head?.status).toBe(413);
    expect(tooLargeCol.result().head?.code).toBe('FILE_TOO_LARGE');
  });

  test('validates bub.static-serve builtin manifest, conditional prompt injection, and autoPreviewAttachments', () => {
    const plugin = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === 'bub.static-serve');
    expect(plugin).toBeDefined();
    expect(plugin?.kind).toBe('bot-capability');
    expect(plugin?.category).toBe('tools');
    expect(plugin?.supportTier).toBe('tier1');
    expect(plugin?.permissions).toContain('static:serve');
    expect(validateWorkshopManifest(plugin).ok).toBe(true);

    // Prompt injection only when enabled === true
    expect(buildStaticServeTurnInstruction(undefined)).toBe('');
    expect(initialCliInstructions('codex', true)).not.toContain('bub static expose');
    const enabledInstr = initialCliInstructions('codex', true, {
      enabled: true,
      installationId: 'inst-1',
      mode: 'gateway_tunnel',
      openBaseUrl: 'https://bubai.app/api/static/open/inst-1',
      mounts: [{ prefix: 'out', writable: true }, { prefix: 'workspace', writable: false }],
    });
    expect(enabledInstr).toContain('bub static expose');

    // autoPreviewAttachments enrichment
    const rawAtt = {
      id: 'att-1',
      name: 'report.html',
      mimeType: 'text/html',
      size: 120,
      url: '/api/uploads/att-1-report.html',
    };
    const enriched = enrichAttachmentWithStaticPreview(
      rawAtt,
      {
        enabled: true,
        installationId: 'inst-1',
        mode: 'gateway_tunnel',
        openBaseUrl: 'https://bubai.app/api/static/open/inst-1',
        autoPreviewAttachments: true,
        mounts: [],
      },
      'bot-1',
    );
    expect(enriched.previewUrl).toBe('/api/static/upload/att-1-report.html');
    expect(enriched.previewKind).toBe('static-file');

    const disabledEnrich = enrichAttachmentWithStaticPreview(
      rawAtt,
      {
        enabled: true,
        installationId: 'inst-1',
        mode: 'gateway_tunnel',
        openBaseUrl: 'https://bubai.app/api/static/open/inst-1',
        autoPreviewAttachments: false,
        mounts: [],
      },
      'bot-1',
    );
    expect(disabledEnrich.previewUrl).toBeUndefined();
  });
});

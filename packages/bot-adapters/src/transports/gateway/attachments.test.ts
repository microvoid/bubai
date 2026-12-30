import fs from 'node:fs';
import { readFile, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import {
  attachmentStoreFilePath,
  attachmentStoreMessageDir,
  downloadEventAttachmentsToStore,
  downloadMessageAttachmentsToStore,
  isDownloadableUploadAttachment,
  legacyAttachmentStoreFilePath,
  persistOutputArtifactsToStore,
  pruneAttachmentStore,
  readArtifact,
  resolveCachedAttachmentPaths,
  rewriteInlineMarkdownImageUrls,
  uploadArtifactsBestEffort,
  withTurnFiles,
} from './attachments.js';
import { formatErrorWithCause, startRuntimeBridge } from './gateway.js';
import type { LocalRuntimeProvider } from './provider.js';
import { openTurnJournal } from './turn-journal.js';
import { TurnLimiter } from '../../core/process/index.js';

function makeEventWithAttachment(): BotTurnRequestedEvent {
  return {
    type: 'bot.turn.requested',
    botId: 'agent-1',
    channel: { id: 'ch-1', name: 'bubai-opt', kind: 'channel' },
    replyTarget: { messageId: 'reply-1', threadId: 'thread-1' },
    triggerMessage: {
      id: 'msg-1',
      senderId: 'user-1',
      senderName: 'whistleryz',
      content: 'check image',
      attachments: [
        {
          id: 'att-1',
          name: 'image.png',
          mimeType: 'image/png',
          size: 11,
          url: '/api/uploads/att-1-image.png',
        },
      ],
    },
    history: [],
    prompt: 'check image',
  } as unknown as BotTurnRequestedEvent;
}

function streamFromBytes(bytes: Uint8Array<ArrayBuffer>) {
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

describe('withTurnFiles download retries', () => {
  test('retries transient fetch failed errors and succeeds', async () => {
    let attempts = 0;
    const sdk = {
      async downloadTurnAttachment() {
        attempts += 1;
        if (attempts < 3) {
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
          });
        }
        return streamFromBytes(new TextEncoder().encode('hello world'));
      },
    };

    const content = await withTurnFiles(
      makeEventWithAttachment(),
      sdk,
      AbortSignal.timeout(5000),
      async (files) => readFile(files.inputs[0]!, 'utf8'),
      { retryBaseMs: 0 },
    );

    expect(attempts).toBe(3);
    expect(content).toBe('hello world');
  });

  test('cleans up partial file and retries on mid-stream error', async () => {
    let attempts = 0;
    const sdk = {
      async downloadTurnAttachment() {
        attempts += 1;
        if (attempts === 1) {
          return new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('partial'));
              controller.error(new TypeError('terminated'));
            },
          });
        }
        return streamFromBytes(new TextEncoder().encode('full payload'));
      },
    };

    const content = await withTurnFiles(
      makeEventWithAttachment(),
      sdk,
      AbortSignal.timeout(5000),
      async (files) => readFile(files.inputs[0]!, 'utf8'),
      { retryBaseMs: 0 },
    );

    expect(attempts).toBe(2);
    expect(content).toBe('full payload');
  });

  test('does not retry non-retryable 4xx HTTP errors', async () => {
    let attempts = 0;
    const sdk = {
      async downloadTurnAttachment() {
        attempts += 1;
        throw Object.assign(new Error('Attachment download failed: HTTP 403'), { status: 403 });
      },
    };

    await expect(
      withTurnFiles(
        makeEventWithAttachment(),
        sdk,
        AbortSignal.timeout(5000),
        async () => 'unreachable',
        { retryBaseMs: 0 },
      ),
    ).rejects.toThrow('HTTP 403');
    expect(attempts).toBe(1);
  });
});

describe('formatErrorWithCause', () => {
  test('preserves plain error messages without cause', () => {
    expect(formatErrorWithCause(new Error('plain failure'))).toBe('plain failure');
  });

  test('includes undici fetch cause and code', () => {
    const err = new TypeError('fetch failed', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
    expect(formatErrorWithCause(err)).toBe('fetch failed: other side closed (UND_ERR_SOCKET)');
  });

  test('does not duplicate code already in cause message', () => {
    const err = new TypeError('fetch failed', {
      cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    });
    expect(formatErrorWithCause(err)).toBe('fetch failed: read ECONNRESET');
  });

  test('unwraps AggregateError causes', () => {
    const agg = new AggregateError(
      [Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' })],
      '',
    );
    const err = new TypeError('fetch failed', { cause: agg });
    expect(formatErrorWithCause(err)).toBe('fetch failed: AggregateError: connect ETIMEDOUT 1.2.3.4:443');
  });
});

describe('rewriteInlineMarkdownImageUrls', () => {
  test('rewrites absolute, file://, angle-bracketed with spaces, relative, and titled image links', () => {
    const attachments = [
      {
        name: 'shot.png',
        url: '/api/uploads/att-1-shot.png',
        mimeType: 'image/png',
        localPath: '/var/folders/ab/shot.png',
      },
      {
        name: 'my chart.png',
        url: '/api/uploads/att-2-chart.png',
        mimeType: 'image/png',
        localPath: '/tmp/out/my chart.png',
      },
      {
        name: 'report.pdf',
        url: '/api/uploads/att-3-report.pdf',
        mimeType: 'application/pdf',
        localPath: '/tmp/out/report.pdf',
      },
    ];

    const input = [
      'A: ![首页 \\[v1\\]](/var/folders/ab/shot.png "Home")',
      'B: ![文件协议](file:///var/folders/ab/shot.png?v=1#top)',
      'C: ![本地主机](file://localhost/tmp/out/my%20chart.png)',
      'D: ![空格路径](</tmp/out/my chart.png> "Chart Title")',
      'E: ![相对路径](./shot.png)',
      'F: ![纯文件名](SHOT.PNG)',
      'G: ![Windows](C:\\Users\\me\\shot.png)',
      'H: ![非图片](/tmp/out/report.pdf)',
    ].join('\n');

    const output = rewriteInlineMarkdownImageUrls(input, attachments);
    expect(output).toBe(
      [
        'A: ![首页 \\[v1\\]](/api/uploads/att-1-shot.png "Home")',
        'B: ![文件协议](/api/uploads/att-1-shot.png)',
        'C: ![本地主机](/api/uploads/att-2-chart.png)',
        'D: ![空格路径](/api/uploads/att-2-chart.png "Chart Title")',
        'E: ![相对路径](/api/uploads/att-1-shot.png)',
        'F: ![纯文件名](/api/uploads/att-1-shot.png)',
        'G: ![Windows](/api/uploads/att-1-shot.png)',
        'H: ![非图片](/tmp/out/report.pdf)',
      ].join('\n'),
    );
  });

  test('prefers exact localPath match over basename match', () => {
    const attachments = [
      {
        name: 'shot.png',
        url: '/api/uploads/att-first.png',
        mimeType: 'image/png',
        localPath: '/tmp/dir-a/shot.png',
      },
      {
        name: 'shot.png',
        url: '/api/uploads/att-second.png',
        mimeType: 'image/png',
        localPath: '/tmp/dir-b/shot.png',
      },
    ];

    const input = '![b](/tmp/dir-b/shot.png) and ![a](/tmp/dir-a/shot.png)';
    expect(rewriteInlineMarkdownImageUrls(input, attachments)).toBe(
      '![b](/api/uploads/att-second.png) and ![a](/api/uploads/att-first.png)',
    );
  });

  test('skips fenced code blocks, indented code lines, inline code, external URLs, and /api/uploads/', () => {
    const attachments = [
      {
        name: 'shot.png',
        url: '/api/uploads/att-1.png',
        mimeType: 'image/png',
        localPath: '/tmp/shot.png',
      },
    ];

    const input = [
      '```md',
      '![fenced-bt](/tmp/shot.png)',
      '```',
      '~~~md',
      '![fenced-tilde](/tmp/shot.png)',
      '~~~',
      '    ![indented-spaces](/tmp/shot.png)',
      '\t![indented-tab](/tmp/shot.png)',
      'Inline `![inline-code](/tmp/shot.png)` and ``![double-tick](/tmp/shot.png)``.',
      'External ![ext](https://example.com/shot.png) ![http](http://example.com/shot.png) ![proto](//cdn.example.com/shot.png)',
      'Data ![data](data:image/png;base64,AAAA) ![blob](blob:https://example.com/1)',
      'Already uploaded ![up](/api/uploads/existing-shot.png)',
      'Real ![real](/tmp/shot.png)',
    ].join('\n');

    const output = rewriteInlineMarkdownImageUrls(input, attachments);
    expect(output).toContain('![fenced-bt](/tmp/shot.png)');
    expect(output).toContain('![fenced-tilde](/tmp/shot.png)');
    expect(output).toContain('    ![indented-spaces](/tmp/shot.png)');
    expect(output).toContain('\t![indented-tab](/tmp/shot.png)');
    expect(output).toContain('`![inline-code](/tmp/shot.png)`');
    expect(output).toContain('``![double-tick](/tmp/shot.png)``');
    expect(output).toContain('![ext](https://example.com/shot.png)');
    expect(output).toContain('![http](http://example.com/shot.png)');
    expect(output).toContain('![proto](//cdn.example.com/shot.png)');
    expect(output).toContain('![data](data:image/png;base64,AAAA)');
    expect(output).toContain('![blob](blob:https://example.com/1)');
    expect(output).toContain('![up](/api/uploads/existing-shot.png)');
    expect(output).toContain('Real ![real](/api/uploads/att-1.png)');
  });

  test('rewrites ordinary Markdown links [label](target) only on exact localPath match (incl. /private & realpathSync variants) and never touches workspace code links', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-link-rewrite-'));
    try {
      const realOutputDir = path.join(tmpDir, 'real-out');
      fs.mkdirSync(realOutputDir, { recursive: true });
      const realPdf = path.join(realOutputDir, 'audit.pdf');
      fs.writeFileSync(realPdf, 'PDF-DATA');
      const symlinkDir = path.join(tmpDir, 'sym-out');
      fs.symlinkSync(realOutputDir, symlinkDir);
      const symlinkPdf = path.join(symlinkDir, 'audit.pdf');

      const attachments = [
        {
          name: 'shot.png',
          url: '/api/uploads/att-img-shot.png',
          mimeType: 'image/png',
          localPath: '/var/folders/ab/bub-turn-1/output/shot.png',
        },
        {
          name: 'report.html',
          url: '/api/uploads/att-html-report.html',
          mimeType: 'text/html',
          localPath: '/private/var/folders/ab/bub-turn-1/output/report.html',
        },
        {
          name: 'audit.pdf',
          url: '/api/uploads/att-pdf-audit.pdf',
          mimeType: 'application/pdf',
          localPath: symlinkPdf,
        },
      ];

      const input = [
        '1: [预览截图](file:///var/folders/ab/bub-turn-1/output/shot.png "Preview")',
        '2: [macOS私有路径](file:///private/var/folders/ab/bub-turn-1/output/shot.png)',
        '3: [HTML报告](file:///var/folders/ab/bub-turn-1/output/report.html)',
        `4: [Realpath文档](file://${fs.realpathSync(realPdf)})`,
        '5: [工作区代码](file:///Users/dev/project/src/server.js)',
        '6: [同名工作区文件](file:///Users/dev/project/docs/report.html)',
        '7: [相对路径不误伤](./report.html) 和 [纯文件名不误伤](shot.png)',
        '8: [![缩略图](/var/folders/ab/bub-turn-1/output/shot.png)](https://example.com/view)',
        '9: [![缩略图2](/var/folders/ab/bub-turn-1/output/shot.png)](/var/folders/ab/bub-turn-1/output/report.html)',
        '10: `[行内代码](/var/folders/ab/bub-turn-1/output/report.html)`',
        '```md',
        '[代码块内](/var/folders/ab/bub-turn-1/output/report.html)',
        '```',
      ].join('\n');

      const output = rewriteInlineMarkdownImageUrls(input, attachments);
      expect(output).toBe(
        [
          '1: [预览截图](/api/uploads/att-img-shot.png "Preview")',
          '2: [macOS私有路径](/api/uploads/att-img-shot.png)',
          '3: [HTML报告](/api/uploads/att-html-report.html)',
          '4: [Realpath文档](/api/uploads/att-pdf-audit.pdf)',
          '5: [工作区代码](file:///Users/dev/project/src/server.js)',
          '6: [同名工作区文件](file:///Users/dev/project/docs/report.html)',
          '7: [相对路径不误伤](./report.html) 和 [纯文件名不误伤](shot.png)',
          '8: [![缩略图](/api/uploads/att-img-shot.png)](https://example.com/view)',
          '9: [![缩略图2](/api/uploads/att-img-shot.png)](/api/uploads/att-html-report.html)',
          '10: `[行内代码](/var/folders/ab/bub-turn-1/output/report.html)`',
          '```md',
          '[代码块内](/var/folders/ab/bub-turn-1/output/report.html)',
          '```',
        ].join('\n'),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('persistent attachment store and TTL pruning', () => {
  test('persists inbound attachments under <stateDir>/attachments/<channelId>/<messageId>/, reuses identical size, cleans only output dir, and persists uploaded outputs', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-att-store-'));
    try {
      let downloadCalls = 0;
      const sdk = {
        async downloadTurnAttachment() {
          downloadCalls += 1;
          return streamFromBytes(new TextEncoder().encode('hello world'));
        },
      };

      const event = makeEventWithAttachment();
      let capturedInputPath = '';
      let capturedOutputDir = '';
      await withTurnFiles(
        event,
        sdk,
        AbortSignal.timeout(5000),
        async (files) => {
          capturedInputPath = files.inputs[0]!;
          capturedOutputDir = files.output;
          fs.writeFileSync(path.join(files.output, 'chart.png'), 'CHART-BYTES');
          const persisted = await persistOutputArtifactsToStore({
            stateDir,
            channelId: event.channel.id,
            messageId: event.replyTarget.messageId,
            files: [{ name: 'chart.png', localPath: path.join(files.output, 'chart.png') }],
          });
          expect(persisted).toEqual([
            attachmentStoreFilePath(stateDir, event.channel.id, event.replyTarget.messageId, 0, 'chart.png'),
          ]);
        },
        { retryBaseMs: 0, stateDir },
      );

      // Output temp dir is cleaned after turn; inbound & output persisted files remain on disk
      expect(fs.existsSync(capturedOutputDir)).toBe(false);
      expect(capturedInputPath).toBe(
        attachmentStoreFilePath(stateDir, event.channel.id, event.triggerMessage.id, 0, 'image.png'),
      );
      expect(fs.readFileSync(capturedInputPath, 'utf8')).toBe('hello world');
      expect(
        fs.readFileSync(
          attachmentStoreFilePath(stateDir, event.channel.id, event.replyTarget.messageId, 0, 'chart.png'),
          'utf8',
        ),
      ).toBe('CHART-BYTES');

      // Second turn with the same message/attachment reuses persisted file without re-downloading
      await withTurnFiles(
        event,
        sdk,
        AbortSignal.timeout(5000),
        async (files) => {
          expect(files.inputs[0]).toBe(capturedInputPath);
        },
        { retryBaseMs: 0, stateDir },
      );
      expect(downloadCalls).toBe(1);

      // resolveCachedAttachmentPaths finds cached file and omits uncached files
      const resolved = resolveCachedAttachmentPaths(
        stateDir,
        event.channel.id,
        event.triggerMessage.id,
        event.triggerMessage.attachments,
      );
      expect(resolved[0]?.localPath).toBe(capturedInputPath);

      // downloadMessageAttachmentsToStore downloads on-demand message attachments
      const onDemand = await downloadMessageAttachmentsToStore({
        stateDir,
        channelId: 'ch-1',
        messageId: 'msg-old-99',
        turnId: 'turn-1',
        attachments: [
          { id: 'att-old', name: 'spec.txt', mimeType: 'text/plain', size: 11, url: '/api/uploads/att-old-spec.txt' },
        ],
        sdk,
        signal: AbortSignal.timeout(5000),
        retryBaseMs: 0,
      });
      expect(downloadCalls).toBe(2);
      expect(onDemand[0]?.localPath).toBe(attachmentStoreFilePath(stateDir, 'ch-1', 'msg-old-99', 0, 'spec.txt'));
      expect(fs.readFileSync(onDemand[0]!.localPath, 'utf8')).toBe('hello world');
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('pruneAttachmentStore removes directories older than maxAgeMs and keeps fresh ones', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-att-prune-'));
    try {
      const oldDir = attachmentStoreMessageDir(stateDir, 'ch-old', 'msg-old');
      const freshDir = attachmentStoreMessageDir(stateDir, 'ch-fresh', 'msg-fresh');
      fs.mkdirSync(oldDir, { recursive: true });
      fs.mkdirSync(freshDir, { recursive: true });
      const oldFile = path.join(oldDir, '0-old.png');
      const freshFile = path.join(freshDir, '0-new.png');
      fs.writeFileSync(oldFile, 'old');
      fs.writeFileSync(freshFile, 'new');

      const now = Date.now();
      const twentyDaysAgo = new Date(now - 20 * 24 * 3600 * 1000);
      await utimes(oldFile, twentyDaysAgo, twentyDaysAgo);
      await utimes(oldDir, twentyDaysAgo, twentyDaysAgo);

      const res = await pruneAttachmentStore(stateDir, 14 * 24 * 3600 * 1000, now);
      expect(res).toEqual({ scannedDirs: 2, removedDirs: 1 });
      expect(fs.existsSync(oldDir)).toBe(false);
      expect(fs.existsSync(path.dirname(oldDir))).toBe(false); // empty channel dir cleaned
      expect(fs.existsSync(freshFile)).toBe(true);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('withTurnFiles routes attachments to true sourceMessageId directory, preserves replyTo original index, reuses cached replyTo with 0 downloads, and avoids trigger-dir duplicates', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-att-owner-'));
    try {
      const chId = 'ch-owner';
      const replyId = 'msg-reply-origin';
      const triggerId = 'msg-trigger-new';
      const inheritedId = 'msg-bare-prev';

      // Pre-populate replyTo attachment at its original index 1
      const cachedReplyAttPath = attachmentStoreFilePath(stateDir, chId, replyId, 1, 'design.png');
      fs.mkdirSync(path.dirname(cachedReplyAttPath), { recursive: true });
      fs.writeFileSync(cachedReplyAttPath, 'DESIGN-PNG'); // 10 bytes

      const downloadCalls: Array<{ turnId: string; sourceId: string; attId: string }> = [];
      const sdk = {
        async downloadTurnAttachment(turnId: string, sourceId: string, att: { id: string }) {
          downloadCalls.push({ turnId, sourceId, attId: att.id });
          if (att.id === 'att-own') return streamFromBytes(new TextEncoder().encode('OWN-BYTES'));
          if (att.id === 'att-reply-0') return streamFromBytes(new TextEncoder().encode('COLD-REPLY'));
          if (att.id === 'att-bare-0') return streamFromBytes(new TextEncoder().encode('BARE-BYTES'));
          throw new Error('Unexpected attachment id: ' + att.id);
        },
      };

      const event = {
        type: 'turn.requested',
        botId: 'agent-1',
        channel: { id: chId, name: 'dev', kind: 'channel', topic: '', replyMode: 'always_thread' },
        replyTarget: { channelId: chId, messageId: 'turn-owner-1' },
        triggerMessage: {
          id: triggerId,
          senderId: 'u-1',
          senderName: 'alice',
          content: 'compare these',
          replyTo: {
            id: replyId,
            sender: 'bob',
            role: 'human',
            content: 'two mockups',
            attachments: [
              { id: 'att-reply-0', name: 'cold.png', mimeType: 'image/png', size: 10, url: '/api/uploads/att-reply-0-cold.png', sourceMessageId: replyId },
              { id: 'att-reply-1', name: 'design.png', mimeType: 'image/png', size: 10, url: '/api/uploads/att-reply-1-design.png', sourceMessageId: replyId },
            ],
          },
          attachments: [
            { id: 'att-own', name: 'own.png', mimeType: 'image/png', size: 9, url: '/api/uploads/att-own-own.png', sourceMessageId: triggerId },
            // Cached replyTo attachment at original index 1 -> MUST hit cache (0 download) and NOT duplicate under triggerId
            { id: 'att-reply-1', name: 'design.png', mimeType: 'image/png', size: 10, url: '/api/uploads/att-reply-1-design.png', sourceMessageId: replyId },
            // Cold replyTo attachment at original index 0 -> MUST download with X-Bubai-Source: replyId into <replyId>/0-cold.png
            { id: 'att-reply-0', name: 'cold.png', mimeType: 'image/png', size: 10, url: '/api/uploads/att-reply-0-cold.png', sourceMessageId: replyId },
            // Non-replyTo inherited source -> per-source counter starting at 0 under <inheritedId>/0-bare.png
            { id: 'att-bare-0', name: 'bare.png', mimeType: 'image/png', size: 10, url: '/api/uploads/att-bare-0-bare.png', sourceMessageId: inheritedId },
          ],
        },
        history: [],
      } as unknown as BotTurnRequestedEvent;

      let resolvedInputs: string[] = [];
      await withTurnFiles(
        event,
        sdk,
        AbortSignal.timeout(5000),
        async (files) => {
          resolvedInputs = [...files.inputs];
        },
        { retryBaseMs: 0, stateDir },
      );

      expect(resolvedInputs).toEqual([
        attachmentStoreFilePath(stateDir, chId, triggerId, 0, 'own.png'),
        attachmentStoreFilePath(stateDir, chId, replyId, 1, 'design.png'),
        attachmentStoreFilePath(stateDir, chId, replyId, 0, 'cold.png'),
        attachmentStoreFilePath(stateDir, chId, inheritedId, 0, 'bare.png'),
      ]);

      // att-reply-1 reused from disk with 0 downloads; others downloaded with true owner sourceMessageId
      expect(downloadCalls).toEqual([
        { turnId: 'turn-owner-1', sourceId: triggerId, attId: 'att-own' },
        { turnId: 'turn-owner-1', sourceId: replyId, attId: 'att-reply-0' },
        { turnId: 'turn-owner-1', sourceId: inheritedId, attId: 'att-bare-0' },
      ]);

      // Trigger message directory ONLY holds its own attachment under <index>/<safeName> (zero duplicate dirty files & no 0- basename prefix)
      const triggerMsgDir = attachmentStoreMessageDir(stateDir, chId, triggerId);
      const triggerDirEntries = fs.readdirSync(triggerMsgDir);
      expect(triggerDirEntries).toEqual(['0']);
      expect(fs.readdirSync(path.join(triggerMsgDir, '0'))).toEqual(['own.png']);
      expect(path.basename(resolvedInputs[0]!)).toBe('own.png');
      expect(fs.readFileSync(attachmentStoreFilePath(stateDir, chId, replyId, 0, 'cold.png'), 'utf8')).toBe('COLD-REPLY');
      expect(fs.readFileSync(attachmentStoreFilePath(stateDir, chId, inheritedId, 0, 'bare.png'), 'utf8')).toBe('BARE-BYTES');
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('uses <index>/<safeName> layout, falls back read-only to legacy <index>-<safeName>, enforces size > 0, prunes nested subdirs, and respects sourceIndex/history index', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-att-v22-'));
    try {
      const chId = 'ch-v22';
      const legacyMsgId = 'msg-legacy';
      const histMsgId = 'msg-hist-src';

      // 1. New layout basename equals original safe filename (no 0- prefix)
      const newPath = attachmentStoreFilePath(stateDir, chId, 'msg-new', 0, 'demo.png');
      expect(newPath.endsWith(path.join('msg-new', '0', 'demo.png'))).toBe(true);
      expect(path.basename(newPath)).toBe('demo.png');

      // 2. Legacy read-only fallback in resolveCachedAttachmentPaths and downloadSingleAttachmentAtomic
      const legacyPath = legacyAttachmentStoreFilePath(stateDir, chId, legacyMsgId, 0, 'old-spec.png');
      fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
      fs.writeFileSync(legacyPath, 'LEGACY-DATA'); // 11 bytes

      const legacyResolved = resolveCachedAttachmentPaths(stateDir, chId, legacyMsgId, [
        { id: 'att-leg', name: 'old-spec.png', mimeType: 'image/png', size: 11, url: '/api/uploads/old-spec.png' },
        // size === 0 MUST NOT falsely hit cache even if file exists
        { id: 'att-zero', name: 'old-spec.png', mimeType: 'image/png', size: 0, url: '/api/uploads/zero.png', sourceIndex: 0 },
      ]);
      expect(legacyResolved[0]?.localPath).toBe(legacyPath);
      expect(legacyResolved[1]?.localPath).toBeUndefined();

      // 3. withTurnFiles uses sourceIndex and history fallback for non-replyTo inherited attachments & reuses legacy path with 0 downloads
      let downloadCalls = 0;
      const sdk = {
        async downloadTurnAttachment(_turnId: string, _sourceId: string, att: { id: string }) {
          downloadCalls += 1;
          if (att.id === 'att-h2') return streamFromBytes(new TextEncoder().encode('HIST-IDX-2'));
          throw new Error('Unexpected download for ' + att.id);
        },
      };

      const histAtt0 = { id: 'att-h0', name: 'first.png', mimeType: 'image/png', size: 10, url: '/api/uploads/first.png' };
      const histAtt1 = { id: 'att-h1', name: 'second.png', mimeType: 'image/png', size: 10, url: '/api/uploads/second.png' };
      const histAtt2 = { id: 'att-h2', name: 'third.png', mimeType: 'image/png', size: 10, url: '/api/uploads/third.png' };

      // Pre-cache histAtt1 at index 1 under new layout
      const histAtt1Path = attachmentStoreFilePath(stateDir, chId, histMsgId, 1, 'second.png');
      fs.mkdirSync(path.dirname(histAtt1Path), { recursive: true });
      fs.writeFileSync(histAtt1Path, 'HIST-IDX-1'); // 10 bytes

      const event = {
        type: 'turn.requested',
        botId: 'bot-1',
        channel: { id: chId, name: 'dev', kind: 'channel', topic: '', replyMode: 'follow_source' },
        replyTarget: { channelId: chId, messageId: 'turn-v22' },
        triggerMessage: {
          id: 'msg-trig',
          senderId: 'u-1',
          senderName: 'alice',
          content: 'check',
          attachments: [
            // Legacy cached file -> reused without download
            { id: 'att-leg', name: 'old-spec.png', mimeType: 'image/png', size: 11, url: '/api/uploads/old-spec.png', sourceMessageId: legacyMsgId, sourceIndex: 0 },
            // Explicit sourceIndex: 1 (even though it's the 1st attachment from histMsgId in triggerMessage.attachments) -> hits cache at index 1!
            { ...histAtt1, sourceMessageId: histMsgId, sourceIndex: 1 },
            // Missing sourceIndex -> falls back to event.history original index (2), NOT 0!
            { ...histAtt2, sourceMessageId: histMsgId },
          ],
        },
        history: [
          {
            id: histMsgId,
            sender: 'bob',
            role: 'human',
            content: 'three images',
            attachments: [histAtt0, histAtt1, histAtt2],
          },
        ],
      } as unknown as BotTurnRequestedEvent;

      let resolvedInputs: string[] = [];
      await withTurnFiles(
        event,
        sdk,
        AbortSignal.timeout(5000),
        async (files) => {
          resolvedInputs = [...files.inputs];
        },
        { retryBaseMs: 0, stateDir },
      );

      expect(downloadCalls).toBe(1);
      expect(resolvedInputs).toEqual([
        legacyPath,
        histAtt1Path,
        attachmentStoreFilePath(stateDir, chId, histMsgId, 2, 'third.png'),
      ]);

      // 4. pruneAttachmentStore inspects 1-level nested <index>/ subdirs for latest mtimeMs
      const now = Date.now();
      const twentyDaysAgo = new Date(now - 20 * 24 * 3600 * 1000);
      const nestedOldFile = attachmentStoreFilePath(stateDir, 'ch-prune', 'msg-nested-old', 0, 'stale.png');
      const nestedFreshFile = attachmentStoreFilePath(stateDir, 'ch-prune', 'msg-nested-fresh', 0, 'fresh.png');
      fs.mkdirSync(path.dirname(nestedOldFile), { recursive: true });
      fs.mkdirSync(path.dirname(nestedFreshFile), { recursive: true });
      fs.writeFileSync(nestedOldFile, 'stale');
      fs.writeFileSync(nestedFreshFile, 'fresh');

      // Age msg-nested-old completely (file, index dir, msg dir)
      await utimes(nestedOldFile, twentyDaysAgo, twentyDaysAgo);
      await utimes(path.dirname(nestedOldFile), twentyDaysAgo, twentyDaysAgo);
      await utimes(attachmentStoreMessageDir(stateDir, 'ch-prune', 'msg-nested-old'), twentyDaysAgo, twentyDaysAgo);

      // Age msg-nested-fresh parent dir & index dir, but keep nested file fresh -> MUST NOT be removed
      await utimes(path.dirname(nestedFreshFile), twentyDaysAgo, twentyDaysAgo);
      await utimes(attachmentStoreMessageDir(stateDir, 'ch-prune', 'msg-nested-fresh'), twentyDaysAgo, twentyDaysAgo);

      const pruneRes = await pruneAttachmentStore(stateDir, 14 * 24 * 3600 * 1000, now);
      expect(pruneRes.removedDirs).toBe(1);
      expect(fs.existsSync(attachmentStoreMessageDir(stateDir, 'ch-prune', 'msg-nested-old'))).toBe(false);
      expect(fs.existsSync(nestedFreshFile)).toBe(true);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('uploadArtifactsBestEffort & gateway graceful degradation', () => {
  test('isolates per-file upload failures and symlink errors without dropping valid artifacts or corrupting localPath pairing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-best-effort-'));
    const output = path.join(root, 'output');
    fs.mkdirSync(output);
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    fs.writeFileSync(path.join(output, 'ok-1.png'), 'PNG-1');
    fs.writeFileSync(path.join(output, 'fail-2.png'), 'PNG-2');
    fs.symlinkSync(outside, path.join(output, 'escape.png'));
    fs.writeFileSync(path.join(output, 'ok-3.png'), 'PNG-3');

    try {
      const uploadedNames: string[] = [];
      const sdk = {
        async uploadFile(form: FormData) {
          const f = form.get('file') as File;
          if (f.name === 'fail-2.png') {
            throw new Error('HTTP 502 Bad Gateway');
          }
          uploadedNames.push(f.name);
          return {
            id: `att-${f.name}`,
            url: `/api/uploads/${f.name}`,
            name: f.name,
            size: f.size,
            mimeType: f.type,
          };
        },
      };

      const res = await uploadArtifactsBestEffort(
        {
          root,
          inputs: [],
          output,
          artifacts: [
            { path: 'ok-1.png' },
            { path: 'fail-2.png' },
            { path: 'escape.png' },
            { path: 'ok-3.png' },
          ],
        },
        sdk,
        'turn-1',
        AbortSignal.timeout(5000),
      );

      expect(uploadedNames).toEqual(['ok-1.png', 'ok-3.png']);
      expect(res.uploaded.map((u) => ({ name: u.attachment.name, localPath: u.localPath }))).toEqual([
        { name: 'ok-1.png', localPath: path.join(output, 'ok-1.png') },
        { name: 'ok-3.png', localPath: path.join(output, 'ok-3.png') },
      ]);
      expect(res.failed).toHaveLength(2);
      expect(res.failed[0]!.path).toBe('fail-2.png');
      expect(res.failed[0]!.error).toContain('HTTP 502');
      expect(res.failed[1]!.path).toBe('escape.png');

      // Aborted signal MUST still propagate rather than being swallowed as a per-file failure
      const abortCtrl = new AbortController();
      abortCtrl.abort(new Error('turn cancelled'));
      await expect(
        uploadArtifactsBestEffort(
          { root, inputs: [], output, artifacts: [{ path: 'ok-1.png' }] },
          sdk,
          'turn-2',
          abortCtrl.signal,
        ),
      ).rejects.toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('startRuntimeBridge degrades gracefully on artifact upload error and still settles completed reply text', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-gw-degrade-'));
    const completedPayloads: Array<{ messageId: string; body: any }> = [];
    let uploadAttempts = 0;
    let activeWs: { send(data: string): unknown } | undefined;
    let resolveReady: (() => void) | undefined;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const server = Bun.serve({
      port: 0,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname.includes('/ws/')) {
          if (srv.upgrade(req)) return undefined;
          return new Response('upgrade failed', { status: 400 });
        }
        if (url.pathname === '/api/uploads' && req.method === 'POST') {
          uploadAttempts += 1;
          const form = await req.formData();
          const file = form.get('file') as File | null;
          if (file?.name === 'broken.png') {
            return Response.json({ error: 'simulated upload failure' }, { status: 500 });
          }
          return Response.json({
            attachment: {
              id: 'att-good',
              url: '/api/uploads/good.png',
              name: file?.name || 'good.png',
              size: file?.size ?? 8,
              mimeType: file?.type || 'image/png',
            },
          });
        }
        const completeMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/complete$/);
        if (completeMatch && req.method === 'POST') {
          const messageId = decodeURIComponent(completeMatch[1]!);
          completedPayloads.push({ messageId, body: await req.json() });
          return Response.json({ ok: true, settled: true, messageId, message: null });
        }
        return Response.json({ ok: true });
      },
      websocket: {
        open(ws) {
          activeWs = ws;
        },
        message(ws, data) {
          const frame = JSON.parse(String(data)) as { type?: string };
          if (frame.type === 'bot.hello') {
            ws.send(
              JSON.stringify({
                type: 'bot.welcome',
                payload: { connectionId: 'conn-1', agentIds: ['bot-gw-1'] },
              }),
            );
            resolveReady?.();
          }
        },
      },
    });

    const provider: LocalRuntimeProvider = {
      async discoverAgents() {
        return [{ id: 'bot-gw-1', externalId: 'ext-1', name: 'TestBot' }];
      },
      prepareTurn(event) {
        return {
          messageId: event.replyTarget.messageId,
          agentId: event.botId,
          bindingKey: event.channel.id,
          stage: 'direct',
        };
      },
      async executeTurn(ctx) {
        fs.writeFileSync(path.join(ctx.files!.output, 'good.png'), 'GOOD-PNG');
        fs.writeFileSync(path.join(ctx.files!.output, 'broken.png'), 'BAD-PNG');
        ctx.files!.artifacts.push({ path: 'good.png' }, { path: 'broken.png' });
        return {
          status: 'completed',
          content: '51 分钟任务全部完成，详见 ![好图](good.png)。',
        };
      },
      stop() {},
    };

    const serverUrl = `http://127.0.0.1:${server.port}`;
    const bridge = await startRuntimeBridge(
      {
        serverUrl,
        botToken: 'bot_test_token',
        stateDir,
        limiter: new TurnLimiter(2),
      },
      provider,
      openTurnJournal(serverUrl, 'test-degrade', stateDir),
    );

    try {
      await readyPromise;
      activeWs!.send(
        JSON.stringify({
          type: 'turn.requested',
          eventId: 'evt-degrade-1',
          botId: 'bot-gw-1',
          externalId: 'ext-1',
          turnId: 'turn-degrade-1',
          channel: { id: 'ch-1', name: 'general', kind: 'channel', topic: '', replyMode: 'always_thread' },
          replyTarget: { messageId: 'turn-degrade-1', threadId: 'thr-1' },
          triggerMessage: { id: 'msg-1', senderId: 'u-1', senderName: 'alice', content: 'run', attachments: [] },
          history: [],
          prompt: 'run',
        }),
      );

      const deadline = Date.now() + 8000;
      while (completedPayloads.length === 0 && Date.now() < deadline) {
        await Bun.sleep(25);
      }

      expect(completedPayloads).toHaveLength(1);
      const settled = completedPayloads[0]!.body;
      expect(settled.status).toBe('completed');
      expect(settled.content).toContain('51 分钟任务全部完成');
      expect(settled.content).toContain('![好图](/api/uploads/good.png)');
      expect(settled.content).toContain('broken.png');
      expect(settled.content).toContain('上传失败');
      expect(settled.attachments).toHaveLength(1);
      expect(settled.attachments[0].name).toBe('good.png');
      expect(uploadAttempts).toBeGreaterThanOrEqual(4); // 1 success + 3 retries for broken.png
    } finally {
      bridge.stop();
      server.stop(true);
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('readArtifact assigns accurate MIME types for HTML/SVG/Markdown/CSV/JSON and overrides generic application/octet-stream without escalating explicit text/plain', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-read-artifact-mime-'));
    const output = path.join(root, 'output');
    fs.mkdirSync(output);
    try {
      const fixtures: Array<[string, string, string]> = [
        ['拍点·夜航.html', '<!doctype html><title>拍点</title>', 'text/html'],
        ['chart.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'image/svg+xml'],
        ['summary.md', '# Hi', 'text/markdown'],
        ['metrics.csv', 'a,b\n1,2\n', 'text/csv'],
        ['data.json', '{"ok":true}', 'application/json'],
        ['blob.unknownext', 'raw', 'application/octet-stream'],
      ];
      for (const [name, content, expectedMime] of fixtures) {
        fs.writeFileSync(path.join(output, name), content, 'utf8');
        const file = await readArtifact({ root, inputs: [], output, artifacts: [] }, { path: name });
        expect(file.type.split(';')[0]).toBe(expectedMime);
      }

      // Generic application/octet-stream falls back to extension lookup
      const genericOverridden = await readArtifact(
        { root, inputs: [], output, artifacts: [] },
        { path: '拍点·夜航.html', mimeType: 'application/octet-stream' },
      );
      expect(genericOverridden.type.split(';')[0]).toBe('text/html');

      // Explicit non-generic MIME (e.g. text/plain on .html) is preserved verbatim
      const explicitPlain = await readArtifact(
        { root, inputs: [], output, artifacts: [] },
        { path: '拍点·夜航.html', mimeType: 'text/plain' },
      );
      expect(explicitPlain.type.split(';')[0]).toBe('text/plain');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('static preview vs upload isolation and inherited attachment fault isolation', () => {
  const hostedSiteCard = {
    id: '1676357f-0000-4000-8000-000000000001',
    name: '极限揉库王',
    mimeType: 'text/html',
    size: 48000,
    url: '/api/static/bundle/1676357f-0000-4000-8000-000000000001/index.html',
    previewUrl: '/api/static/bundle/1676357f-0000-4000-8000-000000000001/index.html',
    previewKind: 'static-site' as const,
    staticMeta: {
      bundleId: '1676357f-0000-4000-8000-000000000001',
      entryFile: 'index.html',
      mode: 'hosted_snapshot' as const,
    },
  };
  const liveTunnelDoc = {
    id: 'att-live-doc',
    name: 'summary.md',
    mimeType: 'text/markdown',
    size: 1200,
    url: '/api/static/open/inst-1/workspace/docs/summary.md',
    previewUrl: '/api/static/open/inst-1/workspace/docs/summary.md',
    previewKind: 'inline-doc' as const,
    staticMeta: {
      installationId: 'inst-1',
      mount: 'workspace',
      relPath: 'docs/summary.md',
      mode: 'gateway_tunnel' as const,
    },
  };
  const enrichedUploadHtml = {
    id: 'att-upload-html',
    name: 'report.html',
    mimeType: 'text/html',
    size: 11,
    url: '/api/uploads/organization/org-1/uploads/channel/ch-1/2026/12/att-upload-html-report.html',
    previewUrl: '/api/static/upload/att-upload-html-report.html',
    previewKind: 'static-file' as const,
    staticMeta: {
      installationId: 'inst-1',
      botId: 'bot-1',
      mode: 'upload' as const,
    },
  };

  test('isDownloadableUploadAttachment excludes hosted/tunnel/upstream previews while preserving upload-backed previews', () => {
    expect(isDownloadableUploadAttachment(hostedSiteCard)).toBe(false);
    expect(isDownloadableUploadAttachment(liveTunnelDoc)).toBe(false);
    expect(
      isDownloadableUploadAttachment({
        url: 'https://bubai.app/api/static/bundle/abc/index.html',
      }),
    ).toBe(false);
    expect(isDownloadableUploadAttachment(enrichedUploadHtml)).toBe(true);
    expect(
      isDownloadableUploadAttachment({
        url: '/api/uploads/att-img-shot.png',
      }),
    ).toBe(true);
  });

  test('withTurnFiles and downloadEventAttachmentsToStore skip static preview cards (even from old unfiltered servers), preserve original indices, and keep enriched uploads downloadable', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-static-iso-'));
    try {
      const downloadedIds: string[] = [];
      const sdk = {
        async downloadTurnAttachment(_turnId: string, _sourceId: string, att: { id: string }) {
          downloadedIds.push(att.id);
          return streamFromBytes(new TextEncoder().encode('hello world'));
        },
      };

      const img0 = {
        id: 'att-img-0',
        name: 'shot0.png',
        mimeType: 'image/png',
        size: 11,
        url: '/api/uploads/att-img-0-shot0.png',
        sourceMessageId: 'msg-root',
        sourceIndex: 0,
      };
      const event = {
        ...makeEventWithAttachment(),
        triggerMessage: {
          id: 'msg-reply',
          senderId: 'user-1',
          senderName: 'whistleryz',
          content: '打开白屏啊',
          attachments: [
            img0,
            { ...hostedSiteCard, sourceMessageId: 'msg-root', sourceIndex: 1 },
            { ...enrichedUploadHtml, sourceMessageId: 'msg-root', sourceIndex: 2 },
            { ...liveTunnelDoc, sourceMessageId: 'msg-reply', sourceIndex: 0 },
          ],
        },
      } as unknown as BotTurnRequestedEvent;

      // 1. withTurnFiles downloads only real uploads, records exact key->path mapping, and skips static cards cleanly
      let capturedInputs: string[] = [];
      let capturedKeyMap: Record<string, string> | undefined;
      await withTurnFiles(
        event,
        sdk,
        AbortSignal.timeout(5000),
        async (files) => {
          capturedInputs = [...files.inputs];
          capturedKeyMap = { ...files.inputPathsByAttachmentKey };
        },
        { retryBaseMs: 0, stateDir },
      );

      expect(downloadedIds).toEqual(['att-img-0', 'att-upload-html']);
      expect(capturedInputs).toEqual([
        attachmentStoreFilePath(stateDir, 'ch-1', 'msg-root', 0, 'shot0.png'),
        attachmentStoreFilePath(stateDir, 'ch-1', 'msg-root', 2, 'report.html'),
      ]);
      expect(capturedKeyMap?.['att-img-0']).toBe(capturedInputs[0]);
      expect(capturedKeyMap?.['att-upload-html']).toBe(capturedInputs[1]);
      expect(capturedKeyMap?.[hostedSiteCard.id]).toBeUndefined();

      // 2. downloadEventAttachmentsToStore + preloadedInputPaths fast-path match downloadable count with 0 extra downloads
      const preloaded = await downloadEventAttachmentsToStore({
        event,
        sdk,
        signal: AbortSignal.timeout(5000),
        stateDir,
        retryBaseMs: 0,
      });
      expect(preloaded).toEqual(capturedInputs);
      await withTurnFiles(
        event,
        sdk,
        AbortSignal.timeout(5000),
        async (files) => {
          expect(files.inputs).toEqual(capturedInputs);
          expect(files.inputPathsByAttachmentKey?.['att-upload-html']).toBe(capturedInputs[1]);
        },
        { retryBaseMs: 0, stateDir, preloadedInputPaths: preloaded },
      );
      expect(downloadedIds).toEqual(['att-img-0', 'att-upload-html']);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('fault-isolates failing inherited thread-root attachments (HTTP 403/404) so replies in the thread still run', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-inherited-403-'));
    try {
      const sdk = {
        async downloadTurnAttachment(_turnId: string, _sourceId: string, att: { id: string }) {
          if (att.id === 'att-root-broken') {
            throw Object.assign(new Error('Attachment download failed: HTTP 403'), { status: 403 });
          }
          return streamFromBytes(new TextEncoder().encode('valid-bytes'));
        },
      };

      const event = {
        ...makeEventWithAttachment(),
        triggerMessage: {
          id: 'msg-reply-2',
          senderId: 'user-1',
          senderName: 'whistleryz',
          content: '@bubai-team-leader 咋回事',
          attachments: [
            {
              id: 'att-root-broken',
              name: 'revoked.png',
              mimeType: 'image/png',
              size: 11,
              url: '/api/uploads/att-root-broken-revoked.png',
              sourceMessageId: 'msg-root',
              sourceIndex: 0,
            },
            {
              id: 'att-root-ok',
              name: 'ok.png',
              mimeType: 'image/png',
              size: 11,
              url: '/api/uploads/att-root-ok-ok.png',
              sourceMessageId: 'msg-root',
              sourceIndex: 1,
            },
          ],
        },
      } as unknown as BotTurnRequestedEvent;

      await withTurnFiles(
        event,
        sdk,
        AbortSignal.timeout(5000),
        async (files) => {
          expect(files.inputs).toEqual([
            attachmentStoreFilePath(stateDir, 'ch-1', 'msg-root', 1, 'ok.png'),
          ]);
          expect(files.inputPathsByAttachmentKey?.['att-root-ok']).toBe(files.inputs[0]);
          expect(files.inputPathsByAttachmentKey?.['att-root-broken']).toBeUndefined();
          expect(files.skippedInputs).toHaveLength(1);
          expect(files.skippedInputs?.[0]?.attachment.id).toBe('att-root-broken');
        },
        { retryBaseMs: 0, stateDir },
      );

      // downloadMessageAttachmentsToStore (used by `bub chat read`) skips static previews and isolates errors when bestEffort=true
      const readFiles = await downloadMessageAttachmentsToStore({
        stateDir,
        channelId: 'ch-1',
        messageId: 'msg-root',
        turnId: 'turn-1',
        attachments: [
          {
            id: 'att-root-broken',
            name: 'revoked.png',
            mimeType: 'image/png',
            size: 11,
            url: '/api/uploads/att-root-broken-revoked.png',
          },
          hostedSiteCard,
          {
            id: 'att-root-ok',
            name: 'ok.png',
            mimeType: 'image/png',
            size: 11,
            url: '/api/uploads/att-root-ok-ok.png',
          },
        ],
        sdk,
        signal: AbortSignal.timeout(5000),
        retryBaseMs: 0,
        bestEffort: true,
      });
      expect(readFiles.map((f) => f.id)).toEqual(['att-root-ok']);
      expect(readFiles[0]?.localPath).toBe(
        attachmentStoreFilePath(stateDir, 'ch-1', 'msg-root', 2, 'ok.png'),
      );
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

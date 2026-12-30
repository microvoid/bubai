import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import { AttachmentUrlPolicy } from '../../common/security/attachment-url.policy.js';
import type { AppConfigService } from '../../config/app-config.service.js';
import { CdnUrlSignerService } from '../../storage/cdn-url-signer.service.js';
import { LocalUploadStorage } from '../../storage/local-upload.storage.js';
import { MediaProbeService } from '../../storage/media-probe.service.js';
import { RangeParserService } from '../../storage/range-parser.service.js';
import { UploadPathService } from '../../storage/upload-path.service.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { TurnUploadAuthGuard } from './guards/turn-upload-auth.guard.js';
import { UploadAccessPolicy } from './policies/upload-access.policy.js';
import { UploadsService } from './services/uploads.service.js';
import { UploadsController } from './uploads.controller.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function createUploadHttpHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-upload-http-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const db = await openChatDatabase({
    dataDir: path.join(tmpDir, 'db'),
    databaseUrl: '',
    beforeDdl: AUTH_DDL,
  });

  const config = {
    authRequired: false,
    uploadDir,
  } as unknown as AppConfigService;

  const rangeParser = new RangeParserService();
  const storage = new LocalUploadStorage(config, rangeParser);
  const uploadPath = new UploadPathService();
  const mediaProbe = new MediaProbeService();
  const workspaceAccess = {
    hasWorkspaceAccess: async () => true,
  } as unknown as WorkspaceAccessPolicy;
  const channelAccess = {
    channelBelongsToOrg: () => true,
    canReadChannel: async () => true,
  } as unknown as ChannelAccessPolicy;
  const uploadAccess = {
    canReadMemberAvatar: async () => false,
    hasRasterSignature: async () => false,
  } as unknown as UploadAccessPolicy;

  const service = new UploadsService(
    db.prisma,
    storage,
    uploadPath,
    mediaProbe,
    config,
    workspaceAccess,
    channelAccess,
    uploadAccess,
  );

  const moduleRef = await Test.createTestingModule({
    controllers: [UploadsController],
    providers: [
      { provide: PRISMA_CLIENT, useValue: db.prisma },
      { provide: UPLOAD_STORAGE, useValue: storage },
      { provide: UploadsService, useValue: service },
      { provide: TurnUploadAuthGuard, useValue: { canActivate: () => true } },
    ],
  })
    .overrideGuard(TurnUploadAuthGuard)
    .useValue({ canActivate: () => true })
    .compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>();
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  cleanups.push(async () => {
    await app.close();
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { baseUrl, db, uploadDir };
}

describe('UploadsController HTTP UTF-8 multipart filenames (real Express + Multer + PGlite + LocalUploadStorage)', () => {
  it('preserves Chinese UTF-8 filenames across upload, DB persistence, URL encoding, and sandboxed download', async () => {
    const { baseUrl, db } = await createUploadHttpHarness();
    const htmlBody = '<!doctype html><h1>废土地下王国 3D</h1>';
    const filename = '废土地下王国_3D世界地图.html';

    const form = new FormData();
    form.set('file', new File([htmlBody], filename, { type: 'text/html' }));

    const uploadRes = await fetch(`${baseUrl}/api/uploads`, {
      method: 'POST',
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const payload = (await uploadRes.json()) as {
      attachment: {
        id: string;
        name: string;
        url: string;
        kind?: string;
        downloadUrl?: string;
        previewUrl?: string;
        previewKind?: string;
        mimeType: string;
        size: number;
      };
    };

    expect(payload.attachment.name).toBe(filename);
    expect(payload.attachment.name).not.toContain('åº');
    expect(AttachmentUrlPolicy.isAllowedAttachmentUrlShape(payload.attachment.url)).toBe(true);
    expect(payload.attachment.kind).toBe('file');
    expect(payload.attachment.downloadUrl).toBe(payload.attachment.url);
    expect(payload.attachment.previewKind).toBe('static-file');
    expect(payload.attachment.previewUrl).toMatch(/^\/api\/static\/upload\//);
    expect(AttachmentUrlPolicy.isAllowedAttachmentUrlShape(payload.attachment.previewUrl)).toBe(true);

    const rows = await db.prisma.upload.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.originalName).toBe(filename);

    const downloadRes = await fetch(`${baseUrl}${payload.attachment.url}`);
    expect(downloadRes.status).toBe(200);
    expect(await downloadRes.text()).toBe(htmlBody);
    expect(downloadRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(downloadRes.headers.get('content-disposition')).toContain(
      `filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
  });

  it('handles emoji, JP/KR CJK, spaces, and literal % without double-decoding corruption', async () => {
    const { baseUrl } = await createUploadHttpHarness();
    const filename = '🚀设计稿_テスト_테스트_50% (final).png';
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const form = new FormData();
    form.set('file', new File([pngBytes], filename, { type: 'image/png' }));

    const uploadRes = await fetch(`${baseUrl}/api/uploads`, { method: 'POST', body: form });
    expect(uploadRes.status).toBe(201);
    const { attachment } = (await uploadRes.json()) as {
      attachment: { name: string; url: string; kind?: string; downloadUrl?: string; previewUrl?: string };
    };
    expect(attachment.name).toBe(filename);
    expect(AttachmentUrlPolicy.isAllowedAttachmentUrlShape(attachment.url)).toBe(true);
    expect(attachment.kind).toBe('file');
    expect(attachment.downloadUrl).toBe(attachment.url);
    // Raster images render inline natively and do not emit a static HTML/doc preview endpoint
    expect(attachment.previewUrl).toBeUndefined();

    const downloadRes = await fetch(`${baseUrl}${attachment.url}`);
    expect(downloadRes.status).toBe(200);
    expect(Buffer.from(await downloadRes.arrayBuffer()).equals(pngBytes)).toBe(true);
  });

  it('caps overlong 100-Chinese-char storedName under filesystem 255-byte NAME_MAX while preserving extension and full display name', async () => {
    const { baseUrl, db } = await createUploadHttpHarness();
    const filename = `${'废土地下王国'.repeat(18)}.html`; // 108 CJK chars = 329 UTF-8 bytes
    expect(Buffer.byteLength(filename, 'utf8')).toBeGreaterThan(255);

    const form = new FormData();
    form.set('file', new File(['<html>ok</html>'], filename, { type: 'text/html' }));

    const uploadRes = await fetch(`${baseUrl}/api/uploads`, { method: 'POST', body: form });
    expect(uploadRes.status).toBe(201);
    const { attachment } = (await uploadRes.json()) as {
      attachment: { name: string; url: string };
    };

    expect(attachment.name).toBe(filename);
    const [row] = await db.prisma.upload.findMany();
    expect(row).toBeDefined();
    expect(Buffer.byteLength(row!.storedName, 'utf8')).toBeLessThanOrEqual(160);
    expect(row!.storedName.endsWith('.html')).toBe(true);

    const downloadRes = await fetch(`${baseUrl}${attachment.url}`);
    expect(downloadRes.status).toBe(200);
    expect(await downloadRes.text()).toBe('<html>ok</html>');
  });

  it('strips path traversal and collapses double dots in filenames while keeping files strictly inside uploadDir', async () => {
    const { baseUrl, uploadDir } = await createUploadHttpHarness();
    const rawName = '../../危险..文件.html';
    const boundary = '----bubaiTestBoundaryTraversal';
    const body = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${rawName}"\r\n` +
        `Content-Type: text/html\r\n\r\n` +
        `<p>safe</p>\r\n` +
        `--${boundary}--\r\n`,
      'utf8',
    );

    const uploadRes = await fetch(`${baseUrl}/api/uploads`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
    expect(uploadRes.status).toBe(201);
    const { attachment } = (await uploadRes.json()) as {
      attachment: { name: string; url: string };
    };

    expect(attachment.name).toBe('危险..文件.html');
    expect(attachment.url).not.toContain('..');
    expect(AttachmentUrlPolicy.isAllowedAttachmentUrlShape(attachment.url)).toBe(true);
    const filesOnDisk = fs.readdirSync(uploadDir);
    expect(filesOnDisk).toHaveLength(1);
    expect(filesOnDisk[0]).not.toContain('..');

    const downloadRes = await fetch(`${baseUrl}${attachment.url}`);
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get('content-disposition')).toMatch(/^attachment; /);
  });

  it('decodes RFC 5987 filename*=UTF-8 headers and produces ASCII-safe CDN signed URLs for Chinese keys', async () => {
    const { baseUrl, db } = await createUploadHttpHarness();
    const boundary = '----bubaiTestBoundaryRfc5987';
    const body = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="fallback.html"; filename*=UTF-8''%E5%BA%9F%E5%9C%9F%E5%9C%B0%E5%9B%BE.html\r\n` +
        `Content-Type: text/html\r\n\r\n` +
        `<p>rfc5987</p>\r\n` +
        `--${boundary}--\r\n`,
      'utf8',
    );

    const uploadRes = await fetch(`${baseUrl}/api/uploads`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
    expect(uploadRes.status).toBe(201);
    const { attachment } = (await uploadRes.json()) as { attachment: { name: string } };
    expect(attachment.name).toBe('废土地图.html');

    const [row] = await db.prisma.upload.findMany();
    const signer = new CdnUrlSignerService();
    const signedUrl = signer.signUrl({
      baseUrl: 'https://files.marktion.cn',
      objectKey: row!.objectKey,
      signKey: 'test-sign-key',
      nowMs: 1_700_000_000_000,
    });
    expect(/^[\x20-\x7e]+$/.test(signedUrl)).toBe(true);
    const parsed = new URL(signedUrl);
    expect(
      signer.verifySignature({
        pathname: parsed.pathname,
        sign: parsed.searchParams.get('sign'),
        t: parsed.searchParams.get('t'),
        signKey: 'test-sign-key',
        nowMs: 1_700_000_000_000,
      }),
    ).toBe(true);
    expect(decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))).toBe(row!.objectKey);
  });
});

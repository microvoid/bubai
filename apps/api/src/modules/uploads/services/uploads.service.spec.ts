import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { ChatPrismaClient } from '@bubai/db';
import type { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import { MediaProbeService } from '../../../storage/media-probe.service.js';
import type { UploadPathService } from '../../../storage/upload-path.service.js';
import type { UploadStorage } from '../../../storage/upload-storage.interface.js';
import type { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import type { UploadAccessPolicy } from '../policies/upload-access.policy.js';
import { UploadsController } from '../uploads.controller.js';
import { UploadsService } from './uploads.service.js';

function createService(overrides: {
  meta?: Record<string, unknown> | null;
  channel?: Record<string, unknown> | null;
  canReadChannel?: boolean;
  hasWorkspaceAccess?: boolean;
  signedUrl?: string | null;
  storageContentType?: string;
  authRequired?: boolean;
}) {
  const prisma = {
    upload: {
      findUnique: vi.fn().mockResolvedValue(overrides.meta ?? null),
      create: vi.fn().mockResolvedValue({}),
    },
    channel: {
      findUnique: vi.fn().mockResolvedValue(overrides.channel ?? null),
    },
  } as unknown as ChatPrismaClient;

  const storage: UploadStorage = {
    driver: 's3',
    detail: 'mock-s3',
    put: vi.fn().mockResolvedValue({ url: '/api/uploads/test', objectKey: 'test' }),
    get: vi.fn().mockResolvedValue({
      status: 200,
      headers: {
        'Content-Type': overrides.storageContentType ?? 'image/png',
        'Content-Length': '4',
      },
      stream: Readable.from([Buffer.from('test')]),
    }),
    getSignedReadUrl: vi.fn().mockReturnValue(overrides.signedUrl ?? null),
  };

  const workspaceAccess = {
    hasWorkspaceAccess: vi.fn().mockResolvedValue(overrides.hasWorkspaceAccess ?? true),
  };

  const service = new UploadsService(
    prisma,
    storage,
    { buildObjectPath: vi.fn(() => 'organization/org-1/uploads/test') } as unknown as UploadPathService,
    new MediaProbeService(),
    { authRequired: overrides.authRequired ?? true } as AppConfigService,
    workspaceAccess as unknown as WorkspaceAccessPolicy,
    {
      channelBelongsToOrg: vi.fn().mockReturnValue(true),
      canReadChannel: vi.fn().mockResolvedValue(overrides.canReadChannel ?? true),
    } as unknown as ChannelAccessPolicy,
    {
      canReadMemberAvatar: vi.fn().mockResolvedValue(false),
      hasRasterSignature: vi.fn().mockResolvedValue(false),
    } as unknown as UploadAccessPolicy,
  );

  return { service, storage, workspaceAccess, prisma };
}

describe('UploadsService signed CDN redirect & security hardening', () => {
  it('returns 302 to signed CDN URL after authorization succeeds', async () => {
    const signedUrl = 'https://cdn.marktion.cn/organization/org-1/uploads/channel/dm-1/2026/12/file.png?sign=abc&t=6933a100';
    const { service, storage } = createService({
      meta: {
        storedName: 'file.png',
        objectKey: 'organization/org-1/uploads/channel/dm-1/2026/12/file.png',
        privateChannelId: 'ch-dm-1',
        organizationId: 'org-1',
      },
      channel: { id: 'ch-dm-1', organizationId: 'org-1', kind: 'dm', visibility: 'private' },
      canReadChannel: true,
      signedUrl,
    });

    const res = await service.readFile({
      rawFilename: 'file.png',
      authUserId: 'u-1',
      viewerUserId: 'u-1',
      authOrgId: 'org-1',
      turnChannelId: null,
    });

    expect(res.status).toBe(302);
    expect(res.headers['Location']).toBe(signedUrl);
    expect(res.headers['Cache-Control']).toBe('private, no-store');
    expect(res.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(res.stream).toBeUndefined();
    expect(storage.get).not.toHaveBeenCalled();
  });

  it('rejects unauthorized requests with 403 before issuing any signed CDN URL', async () => {
    const { service, storage } = createService({
      meta: {
        storedName: 'secret.png',
        objectKey: 'organization/org-1/uploads/channel/dm-1/2026/12/secret.png',
        privateChannelId: 'ch-dm-1',
        organizationId: 'org-1',
      },
      channel: { id: 'ch-dm-1', organizationId: 'org-1', kind: 'dm', visibility: 'private' },
      canReadChannel: false,
      signedUrl: 'https://cdn.marktion.cn/should-not-be-issued',
    });

    await expect(
      service.readFile({
        rawFilename: 'secret.png',
        authUserId: 'u-2',
        viewerUserId: 'u-2',
        authOrgId: 'org-1',
        turnChannelId: null,
      }),
    ).rejects.toThrow(ForbiddenException);

    expect(storage.getSignedReadUrl).not.toHaveBeenCalled();
    expect(storage.get).not.toHaveBeenCalled();
  });

  it('falls back to streaming proxy with nosniff and inline allowed for safe raster images', async () => {
    const { service, storage, workspaceAccess } = createService({
      meta: {
        storedName: 'file.png',
        originalName: 'file.png',
        mimeType: 'image/png',
        objectKey: 'organization/org-1/uploads/channel/ch-1/2026/12/file.png',
        organizationId: 'org-1',
      },
      signedUrl: null,
    });

    const res = await service.readFile({
      rawFilename: 'file.png',
      authUserId: 'u-1',
      viewerUserId: 'u-1',
      authOrgId: 'org-1',
      turnChannelId: null,
    });

    expect(res.status).toBe(200);
    expect(workspaceAccess.hasWorkspaceAccess).toHaveBeenCalledWith('u-1', 'org-1');
    expect(res.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(res.headers['Content-Disposition']).toBeUndefined();
    expect(res.headers['Content-Security-Policy']).toBeUndefined();
    expect(storage.get).toHaveBeenCalledTimes(1);
  });

  it('forces attachment disposition and sandbox CSP on SVG, HTML, XML, and JS uploads', async () => {
    for (const dangerousMime of [
      'image/svg+xml',
      'text/html',
      'application/xhtml+xml',
      'text/xml',
      'application/xml',
      'application/javascript',
      'text/javascript',
    ]) {
      const { service } = createService({
        meta: {
          storedName: 'payload.svg',
          originalName: 'payload.svg',
          mimeType: dangerousMime,
          objectKey: 'organization/org-1/uploads/payload.svg',
          organizationId: 'org-1',
        },
        storageContentType: dangerousMime,
      });

      const res = await service.readFile({
        rawFilename: 'payload.svg',
        authUserId: 'u-1',
        viewerUserId: 'u-1',
        authOrgId: 'org-1',
        turnChannelId: null,
      });

      expect(res.headers['X-Content-Type-Options']).toBe('nosniff');
      expect(res.headers['Content-Disposition']).toMatch(/^attachment; filename="/);
      expect(res.headers['Content-Security-Policy']).toBe("default-src 'none'; sandbox");
    }
  });

  it('rejects missing upload metadata, non-uploader org-less files, and revoked org members', async () => {
    const missing = createService({ meta: null });
    await expect(
      missing.service.readFile({
        rawFilename: 'orphan.png',
        authUserId: 'u-1',
        viewerUserId: 'u-1',
        authOrgId: 'org-1',
        turnChannelId: null,
      }),
    ).rejects.toThrow(NotFoundException);

    const orgless = createService({
      meta: {
        storedName: 'avatar.png',
        originalName: 'avatar.png',
        mimeType: 'image/png',
        scope: 'avatar',
        organizationId: null,
        uploadedByUserId: 'u-owner',
      },
    });
    await expect(
      orgless.service.readFile({
        rawFilename: 'avatar.png',
        authUserId: 'u-other',
        viewerUserId: 'u-other',
        authOrgId: null,
        turnChannelId: null,
      }),
    ).rejects.toThrow(ForbiddenException);
    const ownAvatar = await orgless.service.readFile({
      rawFilename: 'avatar.png',
      authUserId: 'u-owner',
      viewerUserId: 'u-owner',
      authOrgId: null,
      turnChannelId: null,
    });
    expect(ownAvatar.status).toBe(200);

    const revoked = createService({
      meta: {
        storedName: 'team.png',
        originalName: 'team.png',
        mimeType: 'image/png',
        organizationId: 'org-1',
        uploadedByUserId: 'u-1',
      },
      hasWorkspaceAccess: false,
    });
    await expect(
      revoked.service.readFile({
        rawFilename: 'team.png',
        authUserId: 'u-1',
        viewerUserId: 'u-1',
        authOrgId: 'org-1',
        turnChannelId: null,
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('checks workspace membership on non-avatar uploadFile without channelId', async () => {
    const { service } = createService({ hasWorkspaceAccess: false });
    await expect(
      service.uploadFile({
        file: {
          originalname: 'doc.pdf',
          mimetype: 'application/pdf',
          size: 4,
          buffer: Buffer.from('%PDF'),
        },
        authUserId: 'u-outsider',
        viewerUserId: 'u-outsider',
        authOrgId: 'org-1',
        turnChannelId: null,
        scope: 'chat',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('streams tempPath uploads end-to-end without fsp.readFile, computes sha256/dimensions, and unlinks temp file', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-stream-upload-'));
    const tempPath = path.join(tmpDir, 'large-photo.png');
    // Build a 128KB payload with a valid 640x480 PNG header followed by padding
    const pngPayload = Buffer.alloc(128 * 1024, 0x2a);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngPayload, 0);
    pngPayload.writeUInt32BE(640, 16);
    pngPayload.writeUInt32BE(480, 20);
    fs.writeFileSync(tempPath, pngPayload);
    const expectedSha = createHash('sha256').update(pngPayload).digest('hex');

    const readFileSpy = vi.spyOn(fsp, 'readFile');
    try {
      const { service, storage, prisma } = createService({ hasWorkspaceAccess: true });
      const controller = new UploadsController(service);

      const res = await controller.upload(
        {
          originalname: 'large-photo.png',
          mimetype: 'image/png',
          size: pngPayload.length,
          path: tempPath,
        },
        'u-1',
        'u-1',
        'org-1',
        null,
        {},
      );

      expect(readFileSpy).not.toHaveBeenCalled();
      expect(storage.put).toHaveBeenCalledWith(
        expect.stringContaining('-large-photo.png'),
        { filePath: tempPath, size: pngPayload.length },
        'image/png',
        expect.any(Object),
      );
      expect(res.attachment).toMatchObject({
        name: 'large-photo.png',
        mimeType: 'image/png',
        size: pngPayload.length,
        width: 640,
        height: 480,
      });
      expect(prisma.upload.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            sha256: expectedSha,
            width: 640,
            height: 480,
          }),
        }),
      );
      expect(fs.existsSync(tempPath)).toBe(false);
    } finally {
      readFileSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

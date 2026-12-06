import { Readable } from 'node:stream';
import { ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import type { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { MediaProbeService } from '../../../storage/media-probe.service.js';
import type { UploadPathService } from '../../../storage/upload-path.service.js';
import type { UploadStorage } from '../../../storage/upload-storage.interface.js';
import type { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import type { UploadAccessPolicy } from '../policies/upload-access.policy.js';
import { UploadsService } from './uploads.service.js';

function createService(overrides: {
  meta?: Record<string, unknown> | null;
  channel?: Record<string, unknown> | null;
  canReadChannel?: boolean;
  signedUrl?: string | null;
}) {
  const prisma = {
    upload: {
      findUnique: vi.fn().mockResolvedValue(overrides.meta ?? null),
    },
    channel: {
      findUnique: vi.fn().mockResolvedValue(overrides.channel ?? null),
    },
  } as unknown as ChatPrismaClient;

  const storage: UploadStorage = {
    driver: 's3',
    detail: 'mock-s3',
    put: vi.fn(),
    get: vi.fn().mockResolvedValue({
      status: 200,
      headers: { 'Content-Type': 'image/png', 'Content-Length': '4' },
      stream: Readable.from([Buffer.from('test')]),
    }),
    getSignedReadUrl: vi.fn().mockReturnValue(overrides.signedUrl ?? null),
  };

  const service = new UploadsService(
    prisma,
    storage,
    {} as UploadPathService,
    {} as MediaProbeService,
    { authRequired: true } as AppConfigService,
    { hasWorkspaceAccess: vi.fn().mockResolvedValue(true) } as unknown as WorkspaceAccessPolicy,
    {
      channelBelongsToOrg: vi.fn().mockReturnValue(true),
      canReadChannel: vi.fn().mockResolvedValue(overrides.canReadChannel ?? true),
    } as unknown as ChannelAccessPolicy,
    {} as UploadAccessPolicy,
  );

  return { service, storage };
}

describe('UploadsService signed CDN redirect', () => {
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

  it('falls back to streaming proxy when CDN signing is not configured', async () => {
    const { service, storage } = createService({
      meta: {
        storedName: 'file.png',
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
    expect(storage.get).toHaveBeenCalledTimes(1);
  });
});

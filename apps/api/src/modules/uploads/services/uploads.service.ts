import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient, type MessageAttachment } from '@bubai/db';
import { buildUploadPreviewFields } from '@bubx/bot-adapters/transports/gateway';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { MediaProbeService } from '../../../storage/media-probe.service.js';
import { UploadPathService, type UploadScope } from '../../../storage/upload-path.service.js';
import {
  applyUploadResponseHeaders,
  isSafeInlineImageMimeType,
} from '../../../storage/upload-response-headers.js';
import type { StorageReadResult, UploadStorage } from '../../../storage/upload-storage.interface.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { WorkspaceQuotaService } from '../../quotas/workspace-quota.service.js';
import { UploadAccessPolicy } from '../policies/upload-access.policy.js';

const MEDIA_PROBE_HEADER_BYTES = 64 * 1024;

export interface UploadedFileInput {
  originalname: string;
  mimetype: string;
  size: number;
  buffer?: Buffer;
  tempPath?: string;
}

@Injectable()
export class UploadsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    private readonly uploadPath: UploadPathService,
    private readonly mediaProbe: MediaProbeService,
    private readonly config: AppConfigService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly uploadAccess: UploadAccessPolicy,
    @Optional() private readonly workspaceQuota?: WorkspaceQuotaService,
  ) {}

  async uploadFile(params: {
    file?: UploadedFileInput;
    authUserId: string | null;
    viewerUserId: string;
    authOrgId: string | null;
    turnChannelId: string | null;
    formChannelId?: string;
    scope?: UploadScope;
  }) {
    const { file } = params;
    if (!file) {
      throw new BadRequestException('Missing file field');
    }

    const channelId = params.turnChannelId ?? params.formChannelId;
    let privateChannelId: string | null = null;
    let channelOrgId: string | null = params.authOrgId;

    if (channelId) {
      if (!UUID_REGEX.test(channelId)) throw new BadRequestException('Invalid channel');
      const channel = (await this.prisma.channel.findUnique({
        where: { id: channelId },
      })) as ChannelRow | null;
      if (
        !channel ||
        (!params.turnChannelId &&
          (!this.channelAccess.channelBelongsToOrg(channel, params.authOrgId) ||
            !(await this.workspaceAccess.hasWorkspaceAccess(params.viewerUserId, params.authOrgId)) ||
            !(await this.channelAccess.canReadChannel(channel, params.viewerUserId))))
      ) {
        throw new NotFoundException('Channel not found');
      }
      if (channel.kind === 'dm' || channel.visibility === 'private') {
        privateChannelId = channel.id;
      }
      channelOrgId = channel.organizationId ?? params.authOrgId;
    }

    const id = randomUUID();
    const originalName = UploadPathService.normalizeDisplayFilename(file.originalname);
    const safeName = UploadPathService.sanitizeStoredFilename(originalName);
    const storedName = `${id}-${safeName}`;
    const mimeType = file.mimetype || 'application/octet-stream';

    const isAvatar =
      params.scope === 'avatar' &&
      !channelId &&
      Boolean(params.authUserId) &&
      isSafeInlineImageMimeType(mimeType);
    const resolvedScope: UploadScope = isAvatar ? 'avatar' : 'chat';

    if (
      this.config.authRequired &&
      !params.turnChannelId &&
      !channelId &&
      resolvedScope !== 'avatar' &&
      !(await this.workspaceAccess.hasWorkspaceAccess(params.viewerUserId, params.authOrgId))
    ) {
      throw new ForbiddenException('Forbidden');
    }

    if (channelOrgId) {
      try {
        await this.workspaceQuota?.assertCanUpload(channelOrgId, file.size);
      } catch (err) {
        if (file.tempPath) {
          await fsp.unlink(file.tempPath).catch(() => {});
        }
        throw err;
      }
    }

    let sha256: string;
    let probeBuffer: Buffer;
    if (file.tempPath && !file.buffer) {
      [sha256, probeBuffer] = await Promise.all([
        this.hashFileStream(file.tempPath),
        this.readFileHeader(file.tempPath, MEDIA_PROBE_HEADER_BYTES),
      ]);
    } else {
      probeBuffer = file.buffer ?? Buffer.alloc(0);
      sha256 = createHash('sha256').update(probeBuffer).digest('hex');
    }

    const dims = this.mediaProbe.probe(probeBuffer, mimeType);
    const fileInfo = {
      id,
      name: originalName,
      mimeType,
      size: file.size,
      ...(dims.width ? { width: dims.width } : {}),
      ...(dims.height ? { height: dims.height } : {}),
      ...(dims.durationMs ? { durationMs: dims.durationMs } : {}),
    };

    const objectPath = this.uploadPath.buildObjectPath({
      scope: resolvedScope,
      storedName,
      organizationId: channelOrgId,
      channelId,
      userId: params.authUserId,
    });

    const putBody =
      file.tempPath && !file.buffer
        ? { filePath: file.tempPath, size: file.size }
        : (file.buffer ?? Buffer.alloc(0));
    const { url, objectKey } = await this.storage.put(storedName, putBody, mimeType, {
      objectPath,
    });

    await this.prisma.upload.create({
      data: {
        storedName,
        objectKey,
        originalName,
        size: file.size,
        channelId: channelId ?? null,
        scope: resolvedScope,
        sha256,
        width: dims.width ?? null,
        height: dims.height ?? null,
        durationMs: dims.durationMs ?? null,
        mimeType,
        privateChannelId,
        organizationId: channelOrgId,
        uploadedByUserId: params.authUserId,
        pendingAttachment: Prisma.DbNull as unknown as Prisma.InputJsonValue,
      },
    });

    const unifiedFields =
      resolvedScope === 'avatar'
        ? {}
        : buildUploadPreviewFields({
            storedName,
            name: originalName,
            mimeType,
            uploadUrl: url,
          });

    return { attachment: { ...fileInfo, url, ...unifiedFields } };
  }

  async storeServerUpload(params: {
    file: UploadedFileInput;
    channelId: string | null;
    organizationId: string | null;
    privateChannelId: string | null;
    uploadedByUserId: string | null;
  }): Promise<MessageAttachment> {
    const { file, channelId, organizationId, privateChannelId, uploadedByUserId } = params;
    const id = randomUUID();
    const originalName = UploadPathService.normalizeDisplayFilename(file.originalname);
    const safeName = UploadPathService.sanitizeStoredFilename(originalName);
    const storedName = `${id}-${safeName}`;
    const mimeType = file.mimetype || 'application/octet-stream';
    const buf = file.buffer ?? Buffer.alloc(0);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const dims = this.mediaProbe.probe(buf, mimeType);
    const objectPath = this.uploadPath.buildObjectPath({
      scope: 'chat',
      storedName,
      organizationId,
      channelId: channelId ?? undefined,
      userId: uploadedByUserId,
    });

    const { url, objectKey } = await this.storage.put(storedName, buf, mimeType, {
      objectPath,
    });

    await this.prisma.upload.create({
      data: {
        storedName,
        objectKey,
        originalName,
        size: file.size,
        channelId,
        scope: 'chat',
        sha256,
        width: dims.width ?? null,
        height: dims.height ?? null,
        durationMs: dims.durationMs ?? null,
        mimeType,
        privateChannelId,
        organizationId,
        uploadedByUserId,
        pendingAttachment: Prisma.DbNull as unknown as Prisma.InputJsonValue,
      },
    });

    return {
      id,
      name: originalName,
      mimeType,
      size: file.size,
      url,
      ...buildUploadPreviewFields({
        storedName,
        name: originalName,
        mimeType,
        uploadUrl: url,
      }),
      ...(dims.width ? { width: dims.width } : {}),
      ...(dims.height ? { height: dims.height } : {}),
      ...(dims.durationMs ? { durationMs: dims.durationMs } : {}),
    };
  }

  async authorizeFileRead(params: {
    rawFilename: string;
    authUserId: string | null;
    viewerUserId: string;
    authOrgId: string | null;
    turnChannelId: string | null;
  }) {
    const filename = path.basename(params.rawFilename);
    let sharedAvatarType: string | undefined;

    const meta = await this.prisma.upload.findUnique({
      where: { storedName: filename },
    });

    if (this.config.authRequired && !params.turnChannelId && !meta) {
      throw new NotFoundException('File not found');
    }

    if (meta?.scope === 'static_bundle') {
      throw new ForbiddenException('Forbidden');
    }

    if (meta?.pendingAttachment) {
      if (
        !params.authUserId ||
        meta.uploadedByUserId !== params.authUserId ||
        !params.authOrgId ||
        meta.organizationId !== params.authOrgId ||
        !(await this.workspaceAccess.hasWorkspaceAccess(params.authUserId, params.authOrgId))
      ) {
        throw new ForbiddenException('Forbidden');
      }
    } else if (meta?.privateChannelId) {
      if (params.turnChannelId !== meta.privateChannelId) {
        const channel = (await this.prisma.channel.findUnique({
          where: { id: meta.privateChannelId },
        })) as ChannelRow | null;
        if (
          !channel ||
          !this.channelAccess.channelBelongsToOrg(channel, params.authOrgId) ||
          !(await this.workspaceAccess.hasWorkspaceAccess(params.viewerUserId, params.authOrgId)) ||
          !(await this.channelAccess.canReadChannel(channel, params.viewerUserId))
        ) {
          throw new ForbiddenException('Forbidden');
        }
      }
    } else if (meta && !meta.organizationId) {
      if (this.config.authRequired && !params.turnChannelId) {
        if (
          !params.authUserId ||
          meta.uploadedByUserId !== params.authUserId ||
          (meta.scope && meta.scope !== 'avatar')
        ) {
          throw new ForbiddenException('Forbidden');
        }
      }
    } else if (meta?.organizationId && meta.organizationId === params.authOrgId) {
      if (
        this.config.authRequired &&
        !params.turnChannelId &&
        !(await this.workspaceAccess.hasWorkspaceAccess(params.viewerUserId, params.authOrgId))
      ) {
        throw new ForbiddenException('Forbidden');
      }
    } else if (
      meta?.organizationId &&
      meta.organizationId !== params.authOrgId &&
      !params.turnChannelId
    ) {
      const isOwnAvatar =
        Boolean(params.authUserId) &&
        meta.uploadedByUserId === params.authUserId &&
        meta.scope === 'avatar';
      if (!isOwnAvatar) {
        const imageType = meta.mimeType;
        if (
          !params.authOrgId ||
          !params.authUserId ||
          !meta.uploadedByUserId ||
          !isSafeInlineImageMimeType(imageType) ||
          !(await this.uploadAccess.canReadMemberAvatar(
            params.authOrgId,
            params.authUserId,
            meta.uploadedByUserId,
            filename,
            meta.objectKey,
          )) ||
          !(await this.uploadAccess.hasRasterSignature(filename, imageType!, meta.objectKey))
        ) {
          throw new ForbiddenException('Forbidden');
        }
        sharedAvatarType = imageType ?? undefined;
      }
    }

    return { filename, meta, sharedAvatarType };
  }

  async readFile(params: {
    rawFilename: string;
    authUserId: string | null;
    viewerUserId: string;
    authOrgId: string | null;
    turnChannelId: string | null;
    rangeHeader?: string;
  }): Promise<StorageReadResult> {
    const { filename, meta, sharedAvatarType } = await this.authorizeFileRead(params);

    if (meta?.objectKey && this.storage.getSignedReadUrl) {
      const signedUrl = this.storage.getSignedReadUrl(meta.objectKey);
      if (signedUrl) {
        return {
          status: 302,
          headers: {
            Location: signedUrl,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            Vary: 'Cookie, Authorization',
          },
        };
      }
    }

    const result = await this.storage.get(filename, params.rangeHeader, meta?.objectKey);
    if (!result) {
      throw new NotFoundException('File not found');
    }

    const baseHeaders = { ...result.headers };
    if (sharedAvatarType) {
      baseHeaders['Content-Type'] = sharedAvatarType;
    }

    const headers = applyUploadResponseHeaders(baseHeaders, {
      mimeType: sharedAvatarType ?? baseHeaders['Content-Type'] ?? meta?.mimeType,
      declaredMimeType: sharedAvatarType ?? meta?.mimeType,
      filename: meta?.originalName ?? filename,
      forceNoStore:
        this.config.authRequired || Boolean(meta?.privateChannelId) || Boolean(sharedAvatarType),
    });

    return { ...result, headers };
  }

  private async hashFileStream(filePath: string): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath)) {
      hash.update(chunk as Buffer);
    }
    return hash.digest('hex');
  }

  private async readFileHeader(filePath: string, maxBytes: number): Promise<Buffer> {
    const handle = await fsp.open(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }
}

import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient, type MessageAttachment } from '@bubai/db';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { MediaProbeService } from '../../../storage/media-probe.service.js';
import { UploadPathService, type UploadScope } from '../../../storage/upload-path.service.js';
import type { StorageReadResult, UploadStorage } from '../../../storage/upload-storage.interface.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { UploadAccessPolicy } from '../policies/upload-access.policy.js';

export interface UploadedFileInput {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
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
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_').slice(0, 120);
    const storedName = `${id}-${safeName}`;
    const mimeType = file.mimetype || 'application/octet-stream';
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    const dims = this.mediaProbe.probe(file.buffer, mimeType);
    const fileInfo = {
      id,
      name: file.originalname,
      mimeType,
      size: file.size,
      ...(dims.width ? { width: dims.width } : {}),
      ...(dims.height ? { height: dims.height } : {}),
      ...(dims.durationMs ? { durationMs: dims.durationMs } : {}),
    };

    const isAvatar =
      params.scope === 'avatar' &&
      !channelId &&
      Boolean(params.authUserId) &&
      mimeType.startsWith('image/');
    const resolvedScope: UploadScope = isAvatar ? 'avatar' : 'chat';
    const objectPath = this.uploadPath.buildObjectPath({
      scope: resolvedScope,
      storedName,
      organizationId: channelOrgId,
      channelId,
      userId: params.authUserId,
    });

    const { url, objectKey } = await this.storage.put(storedName, file.buffer, mimeType, {
      objectPath,
    });

    await this.prisma.upload.create({
      data: {
        storedName,
        objectKey,
        originalName: file.originalname,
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

    return { attachment: { ...fileInfo, url } };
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
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_').slice(0, 120);
    const storedName = `${id}-${safeName}`;
    const mimeType = file.mimetype || 'application/octet-stream';
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    const dims = this.mediaProbe.probe(file.buffer, mimeType);
    const objectPath = this.uploadPath.buildObjectPath({
      scope: 'chat',
      storedName,
      organizationId,
      channelId: channelId ?? undefined,
      userId: uploadedByUserId,
    });

    const { url, objectKey } = await this.storage.put(storedName, file.buffer, mimeType, {
      objectPath,
    });

    await this.prisma.upload.create({
      data: {
        storedName,
        objectKey,
        originalName: file.originalname,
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
      name: file.originalname,
      mimeType,
      size: file.size,
      url,
      ...(dims.width ? { width: dims.width } : {}),
      ...(dims.height ? { height: dims.height } : {}),
      ...(dims.durationMs ? { durationMs: dims.durationMs } : {}),
    };
  }

  async readFile(params: {
    rawFilename: string;
    authUserId: string | null;
    viewerUserId: string;
    authOrgId: string | null;
    turnChannelId: string | null;
    rangeHeader?: string;
  }): Promise<StorageReadResult> {
    const filename = path.basename(params.rawFilename);
    let sharedAvatarType: string | undefined;

    const meta = await this.prisma.upload.findUnique({
      where: { storedName: filename },
    });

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
    } else if (
      meta?.organizationId &&
      meta.organizationId !== params.authOrgId &&
      (!params.authUserId || meta.uploadedByUserId !== params.authUserId)
    ) {
      const imageType = meta.mimeType;
      if (
        !params.authOrgId ||
        !params.authUserId ||
        !meta.uploadedByUserId ||
        !imageType?.startsWith('image/') ||
        !(await this.uploadAccess.canReadMemberAvatar(
          params.authOrgId,
          params.authUserId,
          meta.uploadedByUserId,
          filename,
          meta.objectKey,
        )) ||
        !(await this.uploadAccess.hasRasterSignature(filename, imageType, meta.objectKey))
      ) {
        throw new ForbiddenException('Forbidden');
      }
      sharedAvatarType = imageType;
    }

    if (meta?.objectKey && this.storage.getSignedReadUrl) {
      const signedUrl = this.storage.getSignedReadUrl(meta.objectKey);
      if (signedUrl) {
        return {
          status: 302,
          headers: {
            Location: signedUrl,
            'Cache-Control': 'private, no-store',
            Vary: 'Cookie, Authorization',
          },
        };
      }
    }

    const result = await this.storage.get(filename, params.rangeHeader, meta?.objectKey);
    if (!result) {
      throw new NotFoundException('File not found');
    }

    const headers = { ...result.headers };
    if (this.config.authRequired || meta?.privateChannelId) {
      headers['Cache-Control'] = 'private, no-store';
    }
    if (sharedAvatarType) {
      headers['Content-Type'] = sharedAvatarType;
      headers['X-Content-Type-Options'] = 'nosniff';
      headers['Cache-Control'] = 'private, no-store';
    }

    return { ...result, headers };
  }
}

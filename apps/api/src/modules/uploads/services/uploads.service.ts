import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { channels, eq, uploads, type ChatDb } from '@buzz-botmux/db';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { DRIZZLE_DB, UPLOAD_STORAGE } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import { AppConfigService } from '../../../config/app-config.service.js';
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
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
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
    soloDraftId?: string;
    formOrganizationId?: string;
  }) {
    const { file } = params;
    if (!file) {
      throw new BadRequestException('Missing file field');
    }

    const channelId = params.turnChannelId ?? params.formChannelId;
    const draftId = params.soloDraftId;
    let privateChannelId: string | null = null;

    if (draftId !== undefined && draftId !== '') {
      if (!params.authUserId) throw new UnauthorizedException('Sign in to attach a Solo file');
      if (channelId || !UUID_REGEX.test(draftId)) {
        throw new BadRequestException('Invalid Solo draft');
      }
      if (!params.authOrgId || params.formOrganizationId !== params.authOrgId) {
        throw new ConflictException('The active community changed');
      }
      if (!(await this.workspaceAccess.hasWorkspaceAccess(params.authUserId, params.authOrgId))) {
        throw new ForbiddenException('Community membership required');
      }
      const [existing] = await this.db
        .select({ id: channels.id })
        .from(channels)
        .where(eq(channels.id, draftId));
      if (existing) throw new ConflictException('This draft is no longer available');
      privateChannelId = draftId;
    } else if (channelId) {
      if (!UUID_REGEX.test(channelId)) throw new BadRequestException('Invalid channel');
      const [channel] = await this.db
        .select()
        .from(channels)
        .where(eq(channels.id, channelId))
        .limit(1);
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
    }

    const id = randomUUID();
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_').slice(0, 120);
    const storedName = `${id}-${safeName}`;
    const mimeType = file.mimetype || 'application/octet-stream';
    const fileInfo = { id, name: file.originalname, mimeType, size: file.size };

    await this.db.insert(uploads).values({
      storedName,
      mimeType,
      privateChannelId,
      organizationId: params.authOrgId,
      uploadedByUserId: params.authUserId,
      pendingAttachment:
        draftId !== undefined && draftId !== ''
          ? { ...fileInfo, url: `/api/uploads/${encodeURIComponent(storedName)}` }
          : null,
    });

    const { url } = await this.storage.put(
      storedName,
      file.buffer,
      mimeType,
      Boolean(channelId && !privateChannelId),
    );
    return { attachment: { ...fileInfo, url } };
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

    const [meta] = await this.db
      .select()
      .from(uploads)
      .where(eq(uploads.storedName, filename))
      .limit(1);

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
        const [channel] = await this.db
          .select()
          .from(channels)
          .where(eq(channels.id, meta.privateChannelId))
          .limit(1);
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
        )) ||
        !(await this.uploadAccess.hasRasterSignature(filename, imageType))
      ) {
        throw new ForbiddenException('Forbidden');
      }
      sharedAvatarType = imageType;
    }

    const result = await this.storage.get(filename, params.rangeHeader);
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

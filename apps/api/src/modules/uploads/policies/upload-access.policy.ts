import { Inject, Injectable } from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import { and, eq, inArray, type ChatDb } from '@buzz-botmux/db';
import { DRIZZLE_DB, UPLOAD_STORAGE } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { UploadStorage } from '../../../storage/upload-storage.interface.js';

@Injectable()
export class UploadAccessPolicy {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    private readonly config: AppConfigService,
  ) {}

  async canReadMemberAvatar(
    orgId: string,
    viewerId: string,
    ownerId: string,
    filename: string,
  ): Promise<boolean> {
    const peers = await this.db
      .select({ id: authSchema.user.id, image: authSchema.user.image })
      .from(authSchema.member)
      .innerJoin(authSchema.user, eq(authSchema.user.id, authSchema.member.userId))
      .where(
        and(
          eq(authSchema.member.organizationId, orgId),
          inArray(authSchema.member.userId, [viewerId, ownerId]),
        ),
      );
    if (!peers.some((p) => p.id === viewerId)) return false;
    const profileImage = peers.find((p) => p.id === ownerId)?.image;
    const assetPath = `/api/uploads/${encodeURIComponent(filename)}`;
    const publicBase = this.config.betterAuthBaseUrl;
    return profileImage === assetPath || profileImage === `${publicBase}${assetPath}`;
  }

  async hasRasterSignature(filename: string, mime: string): Promise<boolean> {
    const prefix = await this.storage.get(filename, 'bytes=0-15');
    if (prefix?.status !== 206 || !prefix.stream) return false;
    const chunks: Buffer[] = [];
    for await (const chunk of prefix.stream) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    const bytes = Buffer.concat(chunks);
    const ascii = bytes.toString('latin1');
    switch (mime) {
      case 'image/png':
        return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
      case 'image/jpeg':
        return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
      case 'image/gif':
        return /^(GIF87a|GIF89a)/.test(ascii);
      case 'image/webp':
        return ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP';
      case 'image/avif':
        return ascii.slice(4, 8) === 'ftyp' && /^(avif|avis)$/.test(ascii.slice(8, 12));
      case 'image/heic':
      case 'image/heif':
        return (
          ascii.slice(4, 8) === 'ftyp' &&
          /^(heic|heix|hevc|hevx|mif1|msf1)$/.test(ascii.slice(8, 12))
        );
      default:
        return false;
    }
  }
}

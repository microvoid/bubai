import { Inject, Injectable } from '@nestjs/common';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { UploadPathService } from '../../../storage/upload-path.service.js';
import type { UploadStorage } from '../../../storage/upload-storage.interface.js';

@Injectable()
export class UploadAccessPolicy {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    private readonly config: AppConfigService,
  ) {}

  async canReadMemberAvatar(
    orgId: string,
    viewerId: string,
    ownerId: string,
    filename: string,
    objectKey?: string | null,
  ): Promise<boolean> {
    const peers = await this.prisma.member.findMany({
      where: {
        organizationId: orgId,
        userId: { in: [viewerId, ownerId] },
      },
      select: {
        user: { select: { id: true, image: true } },
      },
    });
    if (!peers.some((p) => p.user.id === viewerId)) return false;
    const profileImage = peers.find((p) => p.user.id === ownerId)?.user.image;
    const candidates = [
      ...(objectKey ? [UploadPathService.toAppUploadUrl(objectKey)] : []),
      `/api/uploads/${encodeURIComponent(filename)}`,
    ];
    const publicBase = this.config.betterAuthBaseUrl;
    return candidates.some(
      (assetPath) => profileImage === assetPath || profileImage === `${publicBase}${assetPath}`,
    );
  }

  async hasRasterSignature(
    filename: string,
    mime: string,
    objectKey?: string | null,
  ): Promise<boolean> {
    const prefix = await this.storage.get(filename, 'bytes=0-15', objectKey);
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

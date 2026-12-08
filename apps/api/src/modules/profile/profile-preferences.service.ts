import {
  BadRequestException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { isSupportedLocale } from '@bubai/i18n';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import type { UpdateProfilePreferencesDto } from './dto/profile-preferences.dto.js';

@Injectable()
export class ProfilePreferencesService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async getPreferences(userId: string | null): Promise<{ locale: string | null }> {
    const owner = this.requireOwner(userId);
    const user = await this.prisma.user.findUnique({
      where: { id: owner },
      select: { locale: true },
    });
    return { locale: user?.locale ?? null };
  }

  async updatePreferences(
    userId: string | null,
    body: UpdateProfilePreferencesDto,
  ): Promise<{ locale: string | null }> {
    const owner = this.requireOwner(userId);
    const nextLocale = body?.locale ?? null;
    if (nextLocale !== null && !isSupportedLocale(nextLocale)) {
      throw new BadRequestException({ code: 'LOCALE_INVALID' });
    }
    const updated = await this.prisma.user.update({
      where: { id: owner },
      data: { locale: nextLocale },
      select: { locale: true },
    });
    return { locale: updated.locale ?? null };
  }

  private requireOwner(userId: string | null): string {
    if (!userId) {
      throw new UnauthorizedException({ code: 'AUTH_SIGN_IN_REQUIRED' });
    }
    return userId;
  }
}

import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { channels, eq, type ChatDb } from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { AuthenticatedRequest } from '../../../common/decorators/current-user.decorator.js';
import { ChannelAccessPolicy } from '../policies/channel-access.policy.js';

@Injectable()
export class ChannelAccessGuard implements CanActivate {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly policy: ChannelAccessPolicy,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    req.bubai = req.bubai ?? {
      authUserId: null,
      authOrgId: null,
      authenticated: false,
    };
    req.bubai.resolvedChannel = null;

    const rawParam = req.params?.channelId;
    const channelId = Array.isArray(rawParam) ? rawParam[0] : rawParam;
    if (!channelId || !UUID_REGEX.test(channelId)) {
      return true;
    }

    const orgId = req.bubai.authOrgId ?? null;
    const [ch] = await this.db.select().from(channels).where(eq(channels.id, channelId));
    if (ch && !this.policy.channelBelongsToOrg(ch, orgId)) {
      throw new ForbiddenException('Forbidden');
    }
    const queryUserId = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
    const userId = req.bubai.authUserId || queryUserId || 'u-owner';
    if (ch && !(await this.policy.canReadChannel(ch, userId))) {
      throw new NotFoundException('Channel not found');
    }
    req.bubai.resolvedChannel = ch ?? null;
    return true;
  }
}

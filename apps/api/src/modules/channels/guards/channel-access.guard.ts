import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { AuthenticatedRequest } from '../../../common/decorators/current-user.decorator.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { ChannelAccessPolicy } from '../policies/channel-access.policy.js';

@Injectable()
export class ChannelAccessGuard implements CanActivate {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly policy: ChannelAccessPolicy,
    @Optional() private readonly workspaceAccess?: WorkspaceAccessPolicy,
    @Optional() private readonly config?: AppConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    req.bubai = req.bubai ?? {
      authUserId: null,
      authOrgId: null,
      authenticated: false,
    };

    const orgId = req.bubai.authOrgId ?? null;
    const queryUserId = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
    const userId = req.bubai.authUserId || queryUserId || 'u-owner';

    const rawParam = req.params?.channelId;
    const channelId = Array.isArray(rawParam) ? rawParam[0] : rawParam;
    const isUuidChannel = Boolean(channelId && UUID_REGEX.test(channelId));

    const alreadyVerified =
      req.bubai.workspaceAccessVerified?.userId === userId &&
      req.bubai.workspaceAccessVerified?.orgId === orgId;
    const hasPreloadedChannel = isUuidChannel && req.bubai.resolvedChannelId === channelId;

    const needWorkspaceCheck = Boolean(
      this.config?.authRequired && this.workspaceAccess && !alreadyVerified,
    );
    const needChannelLookup = isUuidChannel && !hasPreloadedChannel;

    const checkWorkspace = async (): Promise<{ allowed: boolean; role: string | null }> => {
      if (!needWorkspaceCheck) {
        return { allowed: true, role: req.bubai?.workspaceAccessVerified?.role ?? null };
      }
      if (typeof this.workspaceAccess!.getWorkspaceAccess === 'function') {
        return this.workspaceAccess!.getWorkspaceAccess(userId, orgId);
      }
      const allowed = await this.workspaceAccess!.hasWorkspaceAccess(userId, orgId);
      return { allowed, role: null };
    };

    const [access, lookedUpChannel] = await Promise.all([
      checkWorkspace(),
      needChannelLookup
        ? (this.prisma.channel.findUnique({ where: { id: channelId! } }) as Promise<ChannelRow | null>)
        : Promise.resolve(undefined),
    ]);

    if (!access.allowed) {
      req.bubai.resolvedChannel = null;
      req.bubai.resolvedChannelId = null;
      throw new ForbiddenException('Forbidden');
    }

    if (needWorkspaceCheck) {
      req.bubai.workspaceAccessVerified = { userId, orgId, role: access.role };
    }

    if (!isUuidChannel) {
      req.bubai.resolvedChannel = null;
      req.bubai.resolvedChannelId = null;
      return true;
    }

    const ch: ChannelRow | null = hasPreloadedChannel
      ? ((req.bubai.resolvedChannel as ChannelRow | null) ?? null)
      : (lookedUpChannel ?? null);

    if (ch && !this.policy.channelBelongsToOrg(ch, orgId)) {
      req.bubai.resolvedChannel = null;
      req.bubai.resolvedChannelId = null;
      throw new ForbiddenException('Forbidden');
    }

    const verifiedOrgId =
      (alreadyVerified || needWorkspaceCheck) && orgId ? orgId : null;
    const canRead = !ch
      ? true
      : verifiedOrgId
        ? await this.policy.canReadChannel(ch, userId, { verifiedOrgId })
        : await this.policy.canReadChannel(ch, userId);

    if (!canRead) {
      req.bubai.resolvedChannel = null;
      req.bubai.resolvedChannelId = null;
      throw new NotFoundException('Channel not found');
    }
    req.bubai.resolvedChannel = ch ?? null;
    req.bubai.resolvedChannelId = channelId!;
    return true;
  }
}

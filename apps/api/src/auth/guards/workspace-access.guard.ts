import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { ALLOW_DEFERRED_WORKSPACE_KEY } from '../../common/decorators/allow-deferred-workspace.decorator.js';
import { ALLOW_TURN_UPLOAD_AUTH_KEY } from '../../common/decorators/allow-turn-upload-auth.decorator.js';
import { IS_BOT_ROUTE_KEY } from '../../common/decorators/bot-route.decorator.js';
import type { AuthenticatedRequest } from '../../common/decorators/current-user.decorator.js';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator.js';
import { WorkspaceAccessPolicy } from '../workspace-access.policy.js';

@Injectable()
export class WorkspaceAccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    @Optional() @Inject(PRISMA_CLIENT) private readonly prisma?: ChatPrismaClient,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }

    const targets = [context.getHandler(), context.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets);
    if (isPublic) {
      return true;
    }

    const isBotRoute = this.reflector.getAllAndOverride<boolean>(IS_BOT_ROUTE_KEY, targets);
    if (isBotRoute) {
      return true;
    }

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const allowTurnUpload = this.reflector.getAllAndOverride<boolean>(
      ALLOW_TURN_UPLOAD_AUTH_KEY,
      targets,
    );
    if (allowTurnUpload && req.headers['x-bubai-turn']) {
      return true;
    }

    const queryUserId = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
    const userId = req.bubai?.authUserId || queryUserId || 'u-owner';
    const orgId = req.bubai?.authOrgId ?? null;

    const allowDeferredWorkspace = this.reflector.getAllAndOverride<boolean>(
      ALLOW_DEFERRED_WORKSPACE_KEY,
      targets,
    );
    if (allowDeferredWorkspace && !orgId) {
      return true;
    }

    const rawChannelId = req.params?.channelId;
    const channelId = Array.isArray(rawChannelId) ? rawChannelId[0] : rawChannelId;
    const canPreloadChannel = Boolean(
      channelId && UUID_REGEX.test(channelId) && this.prisma?.channel?.findUnique,
    );

    const checkAccess = async (): Promise<{ allowed: boolean; role: string | null }> => {
      if (typeof this.workspaceAccess.getWorkspaceAccess === 'function') {
        return this.workspaceAccess.getWorkspaceAccess(userId, orgId);
      }
      const allowed = await this.workspaceAccess.hasWorkspaceAccess(userId, orgId);
      return { allowed, role: null };
    };

    const [access, preloadedChannel] = await Promise.all([
      checkAccess(),
      canPreloadChannel
        ? this.prisma!.channel.findUnique({ where: { id: channelId! } })
        : Promise.resolve(undefined),
    ]);

    if (!access.allowed) {
      throw new ForbiddenException('Forbidden');
    }

    req.bubai = req.bubai ?? {
      authUserId: null,
      authOrgId: null,
      authenticated: false,
    };
    req.bubai.workspaceAccessVerified = {
      userId,
      orgId,
      role: access.role,
    };
    if (canPreloadChannel) {
      req.bubai.resolvedChannel = preloadedChannel ?? null;
      req.bubai.resolvedChannelId = channelId!;
    }
    return true;
  }
}

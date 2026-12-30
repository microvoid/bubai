import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import {
  DEFAULT_SITE_PLUGIN_CONFIG,
  isSitePluginAllowedForBot,
  normalizeSitePluginConfig,
  type SitePluginConfig,
} from '@bubx/bot-adapters/workshop';
import type { Request } from 'express';
import { AuthService } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../config/app-config.service.js';

export interface SiteActor {
  kind: 'user' | 'bot';
  userId: string;
  botId: string | null;
  orgId: string | null;
  role: string | null;
  pluginConfig: SitePluginConfig;
  pluginEnabled: boolean;
}

export interface SiteAuthenticatedRequest extends Request {
  siteActor?: SiteActor;
}

export const CurrentSiteActor = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): SiteActor => {
    const req = ctx.switchToHttp().getRequest<SiteAuthenticatedRequest>();
    if (!req.siteActor) throw new UnauthorizedException('Unauthorized');
    return req.siteActor;
  },
);

@Injectable()
export class SiteAccessGuard implements CanActivate {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly config: AppConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest<SiteAuthenticatedRequest>();

    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (bearer.startsWith('bot_') || bearer.startsWith('bot-server_')) {
      const bot = await this.authService.verifyBotRequest(req.headers, null);
      if (!bot.ok || !bot.botUserId) {
        throw new UnauthorizedException('Invalid bot credentials');
      }
      const profile = await this.prisma.agentProfile.findUnique({
        where: { agentId: bot.botUserId },
        select: {
          agentId: true,
          organizationId: true,
          ownerUserId: true,
          archived: true,
        },
      });
      if (!profile || profile.archived) {
        throw new ForbiddenException('Bot profile is inactive');
      }
      const orgId = profile.organizationId ?? null;
      const pluginState = await this.loadOrgSitePluginState(orgId);
      if (!pluginState.enabled) {
        throw new ForbiddenException('Site Hosting plugin (bub.site) is not enabled in this workspace');
      }
      if (!isSitePluginAllowedForBot(pluginState.config, profile.agentId)) {
        throw new ForbiddenException('Site Hosting plugin is not enabled for this bot');
      }
      req.siteActor = {
        kind: 'bot',
        userId: profile.ownerUserId || profile.agentId,
        botId: profile.agentId,
        orgId,
        role: 'bot',
        pluginConfig: pluginState.config,
        pluginEnabled: true,
      };
      return true;
    }

    const identity = await this.authService.resolveRequestIdentity(req.headers);
    if (!identity) {
      throw new UnauthorizedException('Unauthorized');
    }
    const queryUserId = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
    const userId = identity.authenticated ? identity.userId : queryUserId || identity.userId || 'u-owner';
    const orgId = identity.organizationId ?? null;

    const access = await this.workspaceAccess.getWorkspaceAccess(userId, orgId);
    if (!access.allowed) {
      throw new ForbiddenException('Workspace access denied');
    }

    const pluginState = await this.loadOrgSitePluginState(orgId);
    req.siteActor = {
      kind: 'user',
      userId,
      botId: null,
      orgId,
      role: access.role,
      pluginConfig: pluginState.config,
      pluginEnabled: pluginState.enabled,
    };
    return true;
  }

  async loadOrgSitePluginState(organizationId: string | null): Promise<{
    enabled: boolean;
    config: SitePluginConfig;
  }> {
    if (!this.prisma.workshopInstallation?.findFirst) {
      return { enabled: !this.config.authRequired, config: { ...DEFAULT_SITE_PLUGIN_CONFIG, botIds: [] } };
    }
    const row = await this.prisma.workshopInstallation.findFirst({
      where: {
        ...(organizationId ? { organizationId } : { organizationId: null }),
        pluginId: 'bub.site',
        enabled: true,
      },
      orderBy: { updatedAt: 'desc' },
      select: { enabled: true, configJson: true },
    });
    if (!row) {
      return { enabled: false, config: { ...DEFAULT_SITE_PLUGIN_CONFIG, botIds: [] } };
    }
    return {
      enabled: true,
      config: normalizeSitePluginConfig(row.configJson),
    };
  }
}

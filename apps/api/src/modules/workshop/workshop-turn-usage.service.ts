import { BadRequestException, Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import type { ChatPrismaClient, MessageCardData } from '@bubai/db';
import {
  DEFAULT_TURN_USAGE_CONFIG,
  isTurnUsageVisibleForBot,
  normalizeTurnUsageConfig,
  type TurnUsagePluginConfig,
  type WorkshopTurnUsageOverview,
  type WorkspaceTurnUsageState,
} from '@bubx/bot-adapters/workshop';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { BroadcastService } from '../../realtime/broadcast.service.js';
import type { ChannelEventEnvelope } from '../../realtime/interfaces/gateway-socket.interface.js';
import { BootstrapService } from '../bootstrap/bootstrap.service.js';
import { MessageMapper, type FilterableMessageShape } from '../messages/mappers/message.mapper.js';
import { WorkshopTurnUsageOverviewService } from './workshop-turn-usage-overview.service.js';

interface CachedOrgTurnUsage {
  enabled: boolean;
  installationId?: string;
  config: TurnUsagePluginConfig;
  expiresAt: number;
}

interface WorkshopInstallationLike {
  id: string;
  organizationId: string | null;
  pluginId: string;
  enabled: boolean;
  configJson: string;
}

const CACHE_TTL_MS = 10_000;

@Injectable()
export class WorkshopTurnUsageService implements OnModuleInit {
  private readonly orgCache = new Map<string, CachedOrgTurnUsage>();
  private readonly overviewService: WorkshopTurnUsageOverviewService;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly broadcast?: BroadcastService,
    @Optional() private readonly bootstrap?: BootstrapService,
    @Optional() private readonly messageMapper?: MessageMapper,
    @Optional() overviewService?: WorkshopTurnUsageOverviewService,
  ) {
    this.overviewService = overviewService ?? new WorkshopTurnUsageOverviewService(prisma);
  }

  onModuleInit(): void {
    this.bootstrap?.registerTurnUsageProvider((orgId, userId) => this.getOrgTurnUsageState(orgId, userId));
    this.broadcast?.registerTurnUsageFilter({
      filterChannelEventForViewer: (orgId, userId, event) =>
        this.filterChannelEventForViewer(orgId, userId, event),
    });
    this.messageMapper?.registerTurnUsageFilter((orgId, userId, messages) =>
      this.filterFormattedMessages(orgId, userId, messages),
    );
  }

  invalidateOrgCache(organizationId: string | null): void {
    this.orgCache.delete(organizationId ?? '__global__');
  }

  async validateAndNormalizeConfig(
    organizationId: string | null,
    rawConfig: Record<string, unknown> | undefined,
    excludeInstallationId?: string,
    nextEnabled = true,
  ): Promise<TurnUsagePluginConfig> {
    const normalized = normalizeTurnUsageConfig(rawConfig);
    if (normalized.scope === 'selected_bots' && normalized.botIds.length === 0) {
      throw new BadRequestException('Select at least one bot when scope is selected_bots');
    }

    if (organizationId && normalized.scope === 'selected_bots' && normalized.botIds.length > 0) {
      const profiles = await this.prisma.agentProfile.findMany({
        where: { agentId: { in: normalized.botIds } },
        select: { agentId: true, organizationId: true },
      });
      for (const profile of profiles) {
        const mismatch = this.config?.authRequired
          ? profile.organizationId !== organizationId
          : Boolean(profile.organizationId && profile.organizationId !== organizationId);
        if (mismatch) {
          throw new BadRequestException(`Bot "${profile.agentId}" does not belong to this workspace`);
        }
      }
    }

    if (nextEnabled) {
      const existing = await this.prisma.workshopInstallation.findFirst({
        where: {
          ...(organizationId ? { organizationId } : { organizationId: null }),
          pluginId: 'bub.turn-usage',
          enabled: true,
          ...(excludeInstallationId ? { id: { not: excludeInstallationId } } : {}),
        },
        select: { id: true },
      });
      if (existing) {
        throw new BadRequestException(
          'Turn Usage plugin is already enabled in this workspace; edit the existing installation instead',
        );
      }
    }

    return normalized;
  }

  private async loadOrgInstallation(organizationId: string | null): Promise<CachedOrgTurnUsage> {
    const key = organizationId ?? '__global__';
    const now = Date.now();
    const cached = this.orgCache.get(key);
    if (cached && cached.expiresAt > now) return cached;

    const rows = await this.prisma.workshopInstallation.findMany({
      where: {
        ...(organizationId ? { organizationId } : { organizationId: null }),
        pluginId: 'bub.turn-usage',
      },
      orderBy: [{ enabled: 'desc' }, { updatedAt: 'desc' }],
      take: 1,
      select: { id: true, enabled: true, configJson: true },
    });

    const row = rows[0];
    let parsedConfig: TurnUsagePluginConfig = { ...DEFAULT_TURN_USAGE_CONFIG, botIds: [] };
    if (row?.configJson) {
      try {
        parsedConfig = normalizeTurnUsageConfig(JSON.parse(row.configJson));
      } catch {
        parsedConfig = { ...DEFAULT_TURN_USAGE_CONFIG, botIds: [] };
      }
    }

    const entry: CachedOrgTurnUsage = {
      enabled: Boolean(row?.enabled),
      installationId: row?.id,
      config: parsedConfig,
      expiresAt: now + CACHE_TTL_MS,
    };
    this.orgCache.set(key, entry);
    return entry;
  }

  private async isWorkspaceAdmin(organizationId: string | null, userId?: string | null): Promise<boolean> {
    if (!userId) return false;
    if (!organizationId) return !this.config?.authRequired;
    const member = await this.prisma.member.findFirst({
      where: { organizationId, userId },
      select: { role: true },
    });
    if (!member?.role) return false;
    const roles = member.role.split(',').map((r) => r.trim().toLowerCase()).filter(Boolean);
    return roles.includes('owner') || roles.includes('admin');
  }

  async getOrgTurnUsageState(
    organizationId: string | null,
    userId?: string | null,
  ): Promise<WorkspaceTurnUsageState> {
    const entry = await this.loadOrgInstallation(organizationId);
    if (!entry.enabled) {
      return {
        enabled: false,
        ...(entry.installationId ? { installationId: entry.installationId } : {}),
        config: entry.config,
        viewerCanSee: false,
      };
    }
    const viewerCanSee =
      entry.config.audience === 'all' ? true : await this.isWorkspaceAdmin(organizationId, userId);
    return {
      enabled: true,
      installationId: entry.installationId,
      config: entry.config,
      viewerCanSee,
    };
  }

  private stripCardUsage<T extends FilterableMessageShape>(msg: T, state: WorkspaceTurnUsageState): T {
    let changed = false;
    let nextCard = msg.card;
    if (nextCard?.usage) {
      const allowed = msg.senderRole === 'agent' && isTurnUsageVisibleForBot(state, msg.senderId);
      if (!allowed) {
        const { usage: _omitted, ...rest } = nextCard;
        nextCard = rest as MessageCardData;
        changed = true;
      }
    }

    let nextPreviews = msg.replyPreviews;
    if (Array.isArray(msg.replyPreviews) && msg.replyPreviews.length > 0) {
      const mapped = msg.replyPreviews.map((p) => this.stripCardUsage(p, state));
      if (mapped.some((p, i) => p !== msg.replyPreviews![i])) {
        nextPreviews = mapped;
        changed = true;
      }
    }

    if (!changed) return msg;
    return {
      ...msg,
      ...(nextCard !== undefined ? { card: nextCard } : {}),
      ...(nextPreviews !== undefined ? { replyPreviews: nextPreviews } : {}),
    };
  }

  async filterFormattedMessages<T extends FilterableMessageShape>(
    organizationId: string | null,
    userId: string | null | undefined,
    messages: T[],
  ): Promise<T[]> {
    if (messages.length === 0) return messages;
    const hasAnyUsage = messages.some(
      (m) => Boolean(m.card?.usage) || Boolean(m.replyPreviews?.some((p) => Boolean(p.card?.usage))),
    );
    if (!hasAnyUsage) return messages;
    const state = await this.getOrgTurnUsageState(organizationId, userId);
    return messages.map((m) => this.stripCardUsage(m, state));
  }

  async filterChannelEventForViewer(
    organizationId: string | null,
    userId: string | null | undefined,
    event: ChannelEventEnvelope,
  ): Promise<ChannelEventEnvelope> {
    if (event.type !== 'message.created' && event.type !== 'message.updated') return event;
    const payload = event.payload as FilterableMessageShape | null | undefined;
    if (!payload?.card?.usage) return event;
    const state = await this.getOrgTurnUsageState(organizationId, userId);
    const filtered = this.stripCardUsage(payload, state);
    return filtered === payload ? event : { ...event, payload: filtered };
  }

  async notifyConfigChanged(organizationId: string | null): Promise<void> {
    this.invalidateOrgCache(organizationId);
    if (!this.broadcast) return;
    await this.broadcast.broadcastTurnUsageUpdated(organizationId, (userId) =>
      this.getOrgTurnUsageState(organizationId, userId),
    );
  }

  getOverview(
    organizationId: string | null,
    installation?: WorkshopInstallationLike | null,
    windowDays = 7,
  ): Promise<WorkshopTurnUsageOverview> {
    return this.overviewService.getOverview(organizationId, installation?.configJson, windowDays);
  }

  async testInstallation(installation: WorkshopInstallationLike) {
    const cfg = normalizeTurnUsageConfig(
      (() => {
        try {
          return JSON.parse(installation.configJson);
        } catch {
          return {};
        }
      })(),
    );
    const overview = await this.getOverview(installation.organizationId, installation, 7);
    return {
      ok: installation.enabled,
      checks: [
        {
          name: 'Plugin status',
          status: installation.enabled ? ('pass' as const) : ('warn' as const),
          detail: installation.enabled
            ? cfg.scope === 'workspace'
              ? 'Active across all bots in this workspace'
              : `Scoped to ${cfg.botIds.length} selected bot(s)`
            : 'Plugin is currently paused',
        },
        {
          name: 'Visibility policy',
          status: 'pass' as const,
          detail:
            cfg.audience === 'admins'
              ? 'Admins only (server-side stripped for standard members)'
              : 'Visible to all workspace members',
        },
        {
          name: 'Recent usage telemetry',
          status: 'pass' as const,
          detail:
            overview.totalTurns > 0
              ? `Recorded ${overview.totalTurns} turn(s) totaling ${String(Math.max(0, Math.round(overview.totalTokens))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} tokens in the last 7 days`
              : 'Ready; send a message to any supported bot (Pi / Claude / Codex / DSH) to record turn usage',
        },
      ],
      turnUsageOverview: overview,
    };
  }
}

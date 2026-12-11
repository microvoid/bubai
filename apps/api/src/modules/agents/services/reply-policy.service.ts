import {
  BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, Optional,
} from '@nestjs/common';
import {
  Prisma, type AcceptUserPolicy, type AsyncAgentTurnContext, type ChatPrismaClient,
  type MessageCardData, type TriggerMode,
} from '@bubai/db';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { AgentRuntimePolicy } from '../policies/agent-runtime.policy.js';
import { ReplyPolicy, type SmartGateDecision } from '../policies/reply.policy.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ProfileRow = NonNullable<Awaited<ReturnType<ChatPrismaClient['agentProfile']['findUnique']>>>;
type MemberWithChannel = Awaited<
  ReturnType<ChatPrismaClient['channelMember']['findMany']>
>[number] & { channel: ChannelRow };

@Injectable()
export class ReplyPolicyService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly workspaceAccess?: WorkspaceAccessPolicy,
    @Optional() private readonly channelAccess?: ChannelAccessPolicy,
    @Optional() private readonly runtimePolicy?: AgentRuntimePolicy,
  ) {}

  private async loadProfile(agentId: string, orgId: string | null): Promise<ProfileRow> {
    const profile = await this.prisma.agentProfile.findUnique({ where: { agentId } });
    if (!profile) throw new NotFoundException(`Agent "${agentId}" not found`);
    if (this.config?.authRequired) {
      if (!orgId) {
        throw new ForbiddenException({
          code: 'WORKSPACE_FORBIDDEN',
          message: 'Workspace context required',
        });
      }
      const memberOfOrg =
        profile.organizationId === orgId ||
        (this.workspaceAccess ? await this.workspaceAccess.isOrgMember(agentId, orgId) : false);
      if (!memberOfOrg) {
        throw new ForbiddenException({
          code: 'AGENT_WORKSPACE_MISMATCH',
          message: 'Agent belongs to a different workspace',
        });
      }
    } else if (orgId && profile.organizationId && profile.organizationId !== orgId) {
      throw new ForbiddenException({
        code: 'AGENT_WORKSPACE_MISMATCH',
        message: 'Agent belongs to a different workspace',
      });
    }
    return profile;
  }

  private async assertOwner(
    profile: { ownerUserId: string | null; organizationId: string | null },
    actingUserId: string | null,
    orgId: string | null,
    requireExplicitOwner = false,
  ): Promise<void> {
    if (requireExplicitOwner) {
      if (!profile.ownerUserId) {
        throw new ForbiddenException('Agent has no owner configured; conversational policy changes are disabled');
      }
      if (!actingUserId || profile.ownerUserId !== actingUserId) {
        throw new ForbiddenException('Only the bot owner can modify reply policies');
      }
      return;
    }
    if (this.runtimePolicy) {
      const allowed = await this.runtimePolicy.canManageAgent(
        profile, actingUserId, actingUserId ?? undefined, orgId,
      );
      if (!allowed) {
        throw new ForbiddenException({
          code: 'AGENT_MANAGE_FORBIDDEN',
          message: 'Only the agent owner or workspace admin can modify reply policies',
        });
      }
      return;
    }
    if (!profile.ownerUserId) {
      if (this.config?.authRequired) {
        throw new ForbiddenException({
          code: 'AGENT_MANAGE_FORBIDDEN',
          message: 'Only a workspace admin can modify reply policies for an unowned agent',
        });
      }
      return;
    }
    if (!actingUserId || profile.ownerUserId !== actingUserId) {
      throw new ForbiddenException('Only the bot owner can modify reply policies');
    }
  }

  private channelMatchesOrg(channel: { organizationId: string | null }, orgId: string | null): boolean {
    if (this.channelAccess) return this.channelAccess.channelBelongsToOrg(channel, orgId);
    if (this.config?.authRequired) return Boolean(orgId) && channel.organizationId === orgId;
    return !orgId || !channel.organizationId || channel.organizationId === orgId;
  }

  private async canViewerReadChannel(channel: ChannelRow, viewerUserId: string | null): Promise<boolean> {
    return this.channelAccess ? this.channelAccess.canReadChannel(channel, viewerUserId) : true;
  }

  private toTypedProfile(profile: ProfileRow) {
    return {
      ...profile,
      defaultTriggerMode: (profile.defaultTriggerMode as TriggerMode) ?? 'mention',
      defaultAcceptUsers: (profile.defaultAcceptUsers as AcceptUserPolicy | null) ?? null,
    };
  }

  private wrapParse<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }
  }

  private parseGuide(value: unknown, fieldName: string): string | null {
    if (value === null) return null;
    if (typeof value === 'string') return value.trim() || null;
    throw new BadRequestException(`Expected ${fieldName} to be a string or null`);
  }

  private formatPolicySummary(
    profile: ProfileRow,
    visibleRows: MemberWithChannel[],
    recentGateDecisions: SmartGateDecision[],
  ) {
    const typedProfile = this.toTypedProfile(profile);
    const channels = visibleRows.map((member) => {
      const { channel } = member;
      const triggerMode = (member.triggerMode as TriggerMode | null) ?? null;
      const acceptUsers = (member.acceptUsers as AcceptUserPolicy | null) ?? null;
      return {
        channelId: channel.id,
        channelName: channel.name || channel.id,
        channelKind: channel.kind,
        override: { triggerMode, smartGuide: member.smartGuide ?? null, acceptUsers, autoReply: member.autoReply },
        effective: ReplyPolicy.resolveEffectiveReplyPolicy({
          channelKind: channel.kind,
          member: { ...member, triggerMode, acceptUsers },
          profile: typedProfile,
        }),
      };
    });
    return {
      agentId: profile.agentId,
      ownerUserId: profile.ownerUserId,
      defaults: {
        defaultTriggerMode: profile.defaultTriggerMode,
        defaultSmartGuide: profile.defaultSmartGuide ?? null,
        defaultAcceptUsers: typedProfile.defaultAcceptUsers,
      },
      channels,
      recentGateDecisions,
    };
  }

  async getReplyPolicies(agentId: string, viewerUserId: string | null, orgId: string | null) {
    const profile = await this.loadProfile(agentId, orgId);
    const rows = (await this.prisma.channelMember.findMany({
      where: { agentId },
      include: { channel: true },
    })) as unknown as MemberWithChannel[];

    const visibleChannelIds = new Set<string>();
    const checkedChannelIds = new Set<string>();
    const visibleRows: MemberWithChannel[] = [];
    for (const member of rows) {
      const { channel } = member;
      checkedChannelIds.add(channel.id);
      if (channel.archived || !this.channelMatchesOrg(channel, orgId)) continue;
      if (!(await this.canViewerReadChannel(channel, viewerUserId))) continue;
      visibleChannelIds.add(channel.id);
      visibleRows.push(member);
    }

    const rawDecisions = ReplyPolicy.listSmartGateDecisions(agentId, 20);
    const missingIds = [...new Set(rawDecisions.map((d) => d.channelId).filter((id) => id && !checkedChannelIds.has(id)))];
    if (missingIds.length > 0 && this.prisma.channel?.findMany) {
      const extraChannels = (await this.prisma.channel.findMany({
        where: { id: { in: missingIds } },
      })) as unknown as ChannelRow[];
      for (const ch of extraChannels) {
        if (!ch.archived && this.channelMatchesOrg(ch, orgId) && (await this.canViewerReadChannel(ch, viewerUserId))) {
          visibleChannelIds.add(ch.id);
        }
      }
    }
    return this.formatPolicySummary(
      profile,
      visibleRows,
      rawDecisions.filter((d) => visibleChannelIds.has(d.channelId)),
    );
  }

  async getReplyPoliciesForBot(agentId: string) {
    const profile = await this.prisma.agentProfile.findUnique({ where: { agentId } });
    if (!profile) throw new NotFoundException(`Agent "${agentId}" not found`);
    const rows = (await this.prisma.channelMember.findMany({
      where: { agentId },
      include: { channel: true },
    })) as unknown as MemberWithChannel[];
    const visibleRows = rows.filter(
      ({ channel }) => !channel.archived && this.channelMatchesOrg(channel, profile.organizationId),
    );
    return this.formatPolicySummary(profile, visibleRows, ReplyPolicy.listSmartGateDecisions(agentId, 20));
  }

  async updateDefaultReplyPolicy(
    agentId: string, actingUserId: string | null, orgId: string | null, raw: Record<string, unknown>,
  ) {
    const profile = await this.loadProfile(agentId, orgId);
    await this.assertOwner(profile, actingUserId, orgId);

    const patch: Prisma.AgentProfileUpdateInput = { updatedAt: new Date() };
    if (raw.defaultTriggerMode !== undefined) {
      patch.defaultTriggerMode = this.wrapParse(() => ReplyPolicy.parseTriggerMode(raw.defaultTriggerMode));
    }
    if (raw.defaultSmartGuide !== undefined) {
      patch.defaultSmartGuide = this.parseGuide(raw.defaultSmartGuide, 'defaultSmartGuide');
    }
    if (raw.defaultAcceptUsers !== undefined) {
      patch.defaultAcceptUsers =
        raw.defaultAcceptUsers === null
          ? Prisma.DbNull
          : (this.wrapParse(() => ReplyPolicy.parseAcceptUserPolicy(raw.defaultAcceptUsers)) as unknown as Prisma.InputJsonValue);
    }
    await this.prisma.agentProfile.update({ where: { agentId }, data: patch });
    return this.getReplyPolicies(agentId, actingUserId, orgId);
  }

  private async resolveTargetChannel(
    channelRef: string, orgId: string | null, actingUserId: string | null,
  ): Promise<ChannelRow> {
    const cleaned = channelRef.trim().replace(/^#/, '');
    if (!cleaned) throw new BadRequestException('Channel reference is required');
    if (this.config?.authRequired && !orgId) throw new ForbiddenException('Workspace context required');

    if (UUID_RE.test(cleaned)) {
      const row = (await this.prisma.channel.findFirst({ where: { id: cleaned, archived: false } })) as unknown as ChannelRow | null;
      if (!row) throw new NotFoundException(`Channel "${channelRef}" not found`);
      if (!this.channelMatchesOrg(row, orgId)) throw new ForbiddenException('Target channel belongs to a different workspace');
      if (!(await this.canViewerReadChannel(row, actingUserId))) throw new ForbiddenException('Not authorized to access this channel');
      return row;
    }

    const candidates = (await this.prisma.channel.findMany({
      where: { name: cleaned, archived: false, ...(orgId ? { organizationId: orgId } : {}) },
    })) as unknown as ChannelRow[];
    const orgScoped = candidates.filter((c) => this.channelMatchesOrg(c, orgId));
    if (orgScoped.length === 0) throw new NotFoundException(`Channel "${channelRef}" not found`);
    const readable: ChannelRow[] = [];
    for (const candidate of orgScoped) {
      if (await this.canViewerReadChannel(candidate, actingUserId)) readable.push(candidate);
    }
    if (readable.length === 0) throw new ForbiddenException('Not authorized to access this channel');
    if (readable.length > 1) {
      throw new ConflictException({
        error: `Multiple channels match "${channelRef}". Specify a channel ID instead.`,
        candidates: readable.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
      });
    }
    return readable[0]!;
  }

  private parseChannelPatch(raw: Record<string, unknown>) {
    const nextTriggerMode =
      raw.triggerMode === undefined
        ? undefined
        : raw.triggerMode === null
          ? null
          : this.wrapParse(() => ReplyPolicy.parseTriggerMode(raw.triggerMode));
    const nextSmartGuide = raw.smartGuide === undefined ? undefined : this.parseGuide(raw.smartGuide, 'smartGuide');
    const nextAcceptUsers =
      raw.acceptUsers === undefined
        ? undefined
        : raw.acceptUsers === null
          ? null
          : this.wrapParse(() => ReplyPolicy.parseAcceptUserPolicy(raw.acceptUsers));
    return { nextTriggerMode, nextSmartGuide, nextAcceptUsers };
  }

  async updateChannelReplyPolicy(params: {
    agentId: string; channelRef: string; actingUserId: string | null; orgId: string | null;
    raw: Record<string, unknown>; requireExplicitOwner?: boolean; enforceLargePublicChannelConfirmation?: boolean;
  }) {
    const profile = await this.loadProfile(params.agentId, params.orgId);
    await this.assertOwner(profile, params.actingUserId, params.orgId, params.requireExplicitOwner);
    const effectiveOrgId = this.config?.authRequired ? params.orgId : (params.orgId ?? profile.organizationId ?? null);
    const channel = await this.resolveTargetChannel(params.channelRef, effectiveOrgId, params.actingUserId);

    const existingMember = await this.prisma.channelMember.findFirst({
      where: { channelId: channel.id, agentId: params.agentId },
    });
    if (!existingMember && (channel.kind === 'dm' || channel.visibility === 'private')) {
      throw new ForbiddenException('Agent must already be a member of this private channel or DM before updating its reply policy');
    }

    const { nextTriggerMode, nextSmartGuide, nextAcceptUsers } = this.parseChannelPatch(params.raw);
    const typedProfile = this.toTypedProfile(profile);
    const typedExistingMember = existingMember
      ? {
          ...existingMember,
          triggerMode: (existingMember.triggerMode as TriggerMode | null) ?? null,
          acceptUsers: (existingMember.acceptUsers as AcceptUserPolicy | null) ?? null,
        }
      : undefined;

    const previousPolicy = ReplyPolicy.resolveEffectiveReplyPolicy({
      channelKind: channel.kind, member: typedExistingMember, profile: typedProfile,
    });
    const mergedMember = {
      autoReply:
        nextTriggerMode === 'always'
          ? true
          : nextTriggerMode === 'mention' || nextTriggerMode === 'smart'
            ? false
            : (existingMember?.autoReply ?? false),
      triggerMode: nextTriggerMode !== undefined ? nextTriggerMode : (typedExistingMember?.triggerMode ?? null),
      smartGuide: nextSmartGuide !== undefined ? nextSmartGuide : (existingMember?.smartGuide ?? null),
      acceptUsers: nextAcceptUsers !== undefined ? nextAcceptUsers : (typedExistingMember?.acceptUsers ?? null),
    };
    const proposedPolicy = ReplyPolicy.resolveEffectiveReplyPolicy({
      channelKind: channel.kind, member: mergedMember, profile: typedProfile,
    });

    if (
      params.enforceLargePublicChannelConfirmation && !params.raw.confirmed &&
      channel.visibility === 'public' && channel.kind === 'channel' &&
      proposedPolicy.triggerMode === 'always' && previousPolicy.triggerMode !== 'always'
    ) {
      const humanCount = await this.prisma.channelMember.count({ where: { channelId: channel.id, userId: { not: null } } });
      if (humanCount > 10) {
        return {
          ok: false, requiresConfirmation: true,
          reason: `Channel #${channel.name} is a public channel with ${humanCount} human members. Confirm before switching to "always".`,
          channel: { id: channel.id, name: channel.name, kind: channel.kind }, previousPolicy, proposedPolicy,
        };
      }
    }

    const acceptUsersValue =
      mergedMember.acceptUsers === null ? Prisma.DbNull : (mergedMember.acceptUsers as unknown as Prisma.InputJsonValue);
    const updateData = {
      autoReply: mergedMember.autoReply, triggerMode: mergedMember.triggerMode,
      smartGuide: mergedMember.smartGuide, acceptUsers: acceptUsersValue,
    };
    if (existingMember) {
      await this.prisma.channelMember.update({ where: { id: existingMember.id }, data: updateData });
    } else {
      await this.prisma.channelMember.upsert({
        where: { channelId_agentId: { channelId: channel.id, agentId: params.agentId } },
        create: { channelId: channel.id, agentId: params.agentId, ...updateData },
        update: updateData,
      });
    }
    this.channelAccess?.invalidateBotChannelMember?.(channel.id, params.agentId);
    return {
      ok: true, agentId: params.agentId,
      channel: { id: channel.id, name: channel.name, kind: channel.kind },
      previousPolicy, effectivePolicy: proposedPolicy,
    };
  }

  private async resolveTriggerContextForTurn(
    agentId: string, actingTurnId: string,
  ): Promise<{ triggerUserId: string | null; turnOrgId: string | null }> {
    if (!UUID_RE.test(actingTurnId)) throw new BadRequestException('Expected actingTurnId to be a valid turn UUID');
    const asyncTurn = await this.prisma.asyncAgentTurn.findUnique({ where: { id: actingTurnId } });
    let triggerMessageId: string | null = null;
    let turnChannelId: string | null = null;
    if (asyncTurn) {
      const ctx = asyncTurn.context as unknown as AsyncAgentTurnContext;
      if (ctx.botId !== agentId) throw new ForbiddenException('actingTurnId does not belong to this agent');
      triggerMessageId = ctx.triggerMessageId ?? null;
      turnChannelId = asyncTurn.channelId ?? null;
    } else {
      const turnMsg = await this.prisma.message.findFirst({ where: { id: actingTurnId, deletedAt: null } });
      if (!turnMsg) throw new NotFoundException(`Turn "${actingTurnId}" not found`);
      if (turnMsg.senderAgentId !== agentId) throw new ForbiddenException('actingTurnId does not belong to this agent');
      const card = turnMsg.card as MessageCardData | null;
      triggerMessageId = card?.triggerMessageId || turnMsg.agentRequestId || null;
      turnChannelId = turnMsg.channelId ?? null;
    }

    const turnOrgId = turnChannelId
      ? ((await this.prisma.channel.findUnique({ where: { id: turnChannelId }, select: { organizationId: true } }))?.organizationId ?? null)
      : null;
    if (!triggerMessageId) return { triggerUserId: null, turnOrgId };
    const triggerMsg = await this.prisma.message.findFirst({
      where: { id: triggerMessageId, deletedAt: null },
      select: { senderUserId: true, senderAgentId: true },
    });
    return {
      triggerUserId: !triggerMsg || triggerMsg.senderAgentId ? null : (triggerMsg.senderUserId ?? null),
      turnOrgId,
    };
  }

  async updateChannelReplyPolicyFromBotTurn(
    botAuth: BotAuthResult, agentId: string, channelRef: string, raw: Record<string, unknown>,
  ) {
    if (botAuth.botUserId && botAuth.botUserId !== agentId) {
      throw new ForbiddenException('Bot credential is not authorized for this agent');
    }
    const actingTurnId = typeof raw.actingTurnId === 'string' ? raw.actingTurnId.trim() : '';
    if (!actingTurnId) throw new BadRequestException('actingTurnId is required for conversational policy updates');
    const { triggerUserId, turnOrgId } = await this.resolveTriggerContextForTurn(agentId, actingTurnId);
    return this.updateChannelReplyPolicy({
      agentId, channelRef, actingUserId: triggerUserId, orgId: turnOrgId, raw,
      requireExplicitOwner: true, enforceLargePublicChannelConfirmation: true,
    });
  }
}

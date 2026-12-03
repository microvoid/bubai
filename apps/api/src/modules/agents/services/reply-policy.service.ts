import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  type AcceptUserPolicy,
  type AsyncAgentTurnContext,
  type ChatPrismaClient,
  type MessageCardData,
  type TriggerMode,
} from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { ReplyPolicy } from '../policies/reply.policy.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class ReplyPolicyService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  private async loadProfile(agentId: string, orgId: string | null) {
    const profile = await this.prisma.agentProfile.findUnique({
      where: { agentId },
    });
    if (!profile) {
      throw new NotFoundException(`Agent "${agentId}" not found`);
    }
    if (orgId && profile.organizationId && profile.organizationId !== orgId) {
      throw new ForbiddenException('Agent belongs to a different workspace');
    }
    return profile;
  }

  private assertOwner(
    profile: { ownerUserId: string | null },
    actingUserId: string | null,
    requireExplicitOwner = false,
  ) {
    if (!profile.ownerUserId) {
      if (requireExplicitOwner) {
        throw new ForbiddenException('Agent has no owner configured; conversational policy changes are disabled');
      }
      return;
    }
    if (!actingUserId || profile.ownerUserId !== actingUserId) {
      throw new ForbiddenException('Only the bot owner can modify reply policies');
    }
  }

  async getReplyPolicies(agentId: string, orgId: string | null) {
    const profile = await this.loadProfile(agentId, orgId);
    const rows = await this.prisma.channelMember.findMany({
      where: { agentId },
      include: { channel: true },
    });

    const channelPolicies = rows
      .filter(({ channel }) => !channel.archived)
      .map((member) => {
        const { channel } = member;
        return {
          channelId: channel.id,
          channelName: channel.soloTitle || channel.name || channel.id,
          channelKind: channel.kind,
          override: {
            triggerMode: member.triggerMode ?? null,
            smartGuide: member.smartGuide ?? null,
            acceptUsers: (member.acceptUsers as AcceptUserPolicy | null) ?? null,
            autoReply: member.autoReply,
          },
          effective: ReplyPolicy.resolveEffectiveReplyPolicy({
            channelKind: channel.kind,
            member: {
              ...member,
              triggerMode: (member.triggerMode as TriggerMode | null) ?? null,
              acceptUsers: (member.acceptUsers as AcceptUserPolicy | null) ?? null,
            },
            profile: {
              ...profile,
              defaultTriggerMode: (profile.defaultTriggerMode as TriggerMode) ?? 'mention',
              defaultAcceptUsers: (profile.defaultAcceptUsers as AcceptUserPolicy | null) ?? null,
            },
          }),
        };
      });

    return {
      agentId: profile.agentId,
      ownerUserId: profile.ownerUserId,
      defaults: {
        defaultTriggerMode: profile.defaultTriggerMode,
        defaultSmartGuide: profile.defaultSmartGuide ?? null,
        defaultAcceptUsers: (profile.defaultAcceptUsers as AcceptUserPolicy | null) ?? null,
      },
      channels: channelPolicies,
      recentGateDecisions: ReplyPolicy.listSmartGateDecisions(agentId, 20),
    };
  }

  async updateDefaultReplyPolicy(
    agentId: string,
    actingUserId: string | null,
    orgId: string | null,
    raw: Record<string, unknown>,
  ) {
    const profile = await this.loadProfile(agentId, orgId);
    this.assertOwner(profile, actingUserId);

    const patch: Prisma.AgentProfileUpdateInput = {
      updatedAt: new Date(),
    };
    if (raw.defaultTriggerMode !== undefined) {
      try {
        patch.defaultTriggerMode = ReplyPolicy.parseTriggerMode(raw.defaultTriggerMode);
      } catch (err) {
        throw new BadRequestException(err instanceof Error ? err.message : String(err));
      }
    }
    if (raw.defaultSmartGuide !== undefined) {
      if (raw.defaultSmartGuide === null) {
        patch.defaultSmartGuide = null;
      } else if (typeof raw.defaultSmartGuide === 'string') {
        patch.defaultSmartGuide = raw.defaultSmartGuide.trim() || null;
      } else {
        throw new BadRequestException('Expected defaultSmartGuide to be a string or null');
      }
    }
    if (raw.defaultAcceptUsers !== undefined) {
      if (raw.defaultAcceptUsers === null) {
        patch.defaultAcceptUsers = Prisma.DbNull;
      } else {
        try {
          patch.defaultAcceptUsers = ReplyPolicy.parseAcceptUserPolicy(
            raw.defaultAcceptUsers,
          ) as unknown as Prisma.InputJsonValue;
        } catch (err) {
          throw new BadRequestException(err instanceof Error ? err.message : String(err));
        }
      }
    }

    await this.prisma.agentProfile.update({
      where: { agentId },
      data: patch,
    });

    return this.getReplyPolicies(agentId, orgId);
  }

  private async resolveTargetChannel(channelRef: string, orgId: string | null) {
    const cleaned = channelRef.trim().replace(/^#/, '');
    if (!cleaned) throw new BadRequestException('Channel reference is required');

    if (UUID_RE.test(cleaned)) {
      const row = await this.prisma.channel.findFirst({
        where: { id: cleaned, archived: false },
      });
      if (!row) throw new NotFoundException(`Channel "${channelRef}" not found`);
      if (orgId && row.organizationId && row.organizationId !== orgId) {
        throw new ForbiddenException('Target channel belongs to a different workspace');
      }
      return row;
    }

    const candidates = await this.prisma.channel.findMany({
      where: {
        name: cleaned,
        archived: false,
        ...(orgId ? { organizationId: orgId } : {}),
      },
    });
    if (candidates.length === 0) {
      throw new NotFoundException(`Channel "${channelRef}" not found`);
    }
    if (candidates.length > 1) {
      throw new ConflictException({
        error: `Multiple channels match "${channelRef}". Specify a channel ID instead.`,
        candidates: candidates.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
      });
    }
    return candidates[0]!;
  }

  async updateChannelReplyPolicy(params: {
    agentId: string;
    channelRef: string;
    actingUserId: string | null;
    orgId: string | null;
    raw: Record<string, unknown>;
    requireExplicitOwner?: boolean;
    enforceLargePublicChannelConfirmation?: boolean;
  }) {
    const profile = await this.loadProfile(params.agentId, params.orgId);
    this.assertOwner(profile, params.actingUserId, params.requireExplicitOwner);
    const channel = await this.resolveTargetChannel(
      params.channelRef,
      params.orgId ?? profile.organizationId ?? null,
    );

    const existingMember = await this.prisma.channelMember.findFirst({
      where: { channelId: channel.id, agentId: params.agentId },
    });

    let nextTriggerMode: TriggerMode | null | undefined = undefined;
    if (params.raw.triggerMode !== undefined) {
      if (params.raw.triggerMode === null) {
        nextTriggerMode = null;
      } else {
        try {
          nextTriggerMode = ReplyPolicy.parseTriggerMode(params.raw.triggerMode);
        } catch (err) {
          throw new BadRequestException(err instanceof Error ? err.message : String(err));
        }
      }
    }

    let nextSmartGuide: string | null | undefined = undefined;
    if (params.raw.smartGuide !== undefined) {
      if (params.raw.smartGuide === null) {
        nextSmartGuide = null;
      } else if (typeof params.raw.smartGuide === 'string') {
        nextSmartGuide = params.raw.smartGuide.trim() || null;
      } else {
        throw new BadRequestException('Expected smartGuide to be a string or null');
      }
    }

    let nextAcceptUsers: AcceptUserPolicy | null | undefined = undefined;
    if (params.raw.acceptUsers !== undefined) {
      if (params.raw.acceptUsers === null) {
        nextAcceptUsers = null;
      } else {
        try {
          nextAcceptUsers = ReplyPolicy.parseAcceptUserPolicy(params.raw.acceptUsers);
        } catch (err) {
          throw new BadRequestException(err instanceof Error ? err.message : String(err));
        }
      }
    }

    const typedProfile = {
      ...profile,
      defaultTriggerMode: (profile.defaultTriggerMode as TriggerMode) ?? 'mention',
      defaultAcceptUsers: (profile.defaultAcceptUsers as AcceptUserPolicy | null) ?? null,
    };
    const typedExistingMember = existingMember
      ? {
          ...existingMember,
          triggerMode: (existingMember.triggerMode as TriggerMode | null) ?? null,
          acceptUsers: (existingMember.acceptUsers as AcceptUserPolicy | null) ?? null,
        }
      : undefined;

    const previousPolicy = ReplyPolicy.resolveEffectiveReplyPolicy({
      channelKind: channel.kind,
      member: typedExistingMember,
      profile: typedProfile,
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
      channelKind: channel.kind,
      member: mergedMember,
      profile: typedProfile,
    });

    if (
      params.enforceLargePublicChannelConfirmation &&
      !params.raw.confirmed &&
      channel.visibility === 'public' &&
      channel.kind === 'channel' &&
      proposedPolicy.triggerMode === 'always' &&
      previousPolicy.triggerMode !== 'always'
    ) {
      const humanCount = await this.prisma.channelMember.count({
        where: { channelId: channel.id, userId: { not: null } },
      });
      if (humanCount > 10) {
        return {
          ok: false,
          requiresConfirmation: true,
          reason: `Channel #${channel.name} is a public channel with ${humanCount} human members. Confirm before switching to "always".`,
          channel: { id: channel.id, name: channel.name, kind: channel.kind },
          previousPolicy,
          proposedPolicy,
        };
      }
    }

    const acceptUsersValue =
      mergedMember.acceptUsers === null
        ? Prisma.DbNull
        : (mergedMember.acceptUsers as unknown as Prisma.InputJsonValue);

    if (existingMember) {
      await this.prisma.channelMember.update({
        where: { id: existingMember.id },
        data: {
          autoReply: mergedMember.autoReply,
          triggerMode: mergedMember.triggerMode,
          smartGuide: mergedMember.smartGuide,
          acceptUsers: acceptUsersValue,
        },
      });
    } else {
      await this.prisma.channelMember.upsert({
        where: {
          channelId_agentId: { channelId: channel.id, agentId: params.agentId },
        },
        create: {
          channelId: channel.id,
          agentId: params.agentId,
          autoReply: mergedMember.autoReply,
          triggerMode: mergedMember.triggerMode,
          smartGuide: mergedMember.smartGuide,
          acceptUsers: acceptUsersValue,
        },
        update: {
          autoReply: mergedMember.autoReply,
          triggerMode: mergedMember.triggerMode,
          smartGuide: mergedMember.smartGuide,
          acceptUsers: acceptUsersValue,
        },
      });
    }

    return {
      ok: true,
      agentId: params.agentId,
      channel: { id: channel.id, name: channel.name, kind: channel.kind },
      previousPolicy,
      effectivePolicy: proposedPolicy,
    };
  }

  /**
   * Unforgeable server-side resolution of the human user who triggered a given bot turn.
   * Prevents prompt injection from non-owners attempting to alter bot reply policies.
   */
  private async resolveTriggerUserIdForTurn(agentId: string, actingTurnId: string): Promise<string | null> {
    if (!UUID_RE.test(actingTurnId)) {
      throw new BadRequestException('Expected actingTurnId to be a valid turn UUID');
    }

    // 1. Check async_agent_turns (async_push turns)
    const asyncTurn = await this.prisma.asyncAgentTurn.findUnique({
      where: { id: actingTurnId },
    });
    let triggerMessageId: string | null = null;
    if (asyncTurn) {
      const ctx = asyncTurn.context as unknown as AsyncAgentTurnContext;
      if (ctx.botId !== agentId) {
        throw new ForbiddenException('actingTurnId does not belong to this agent');
      }
      triggerMessageId = ctx.triggerMessageId ?? null;
    } else {
      // 2. Check placeholder / settled bot message in messages table
      const turnMsg = await this.prisma.message.findFirst({
        where: { id: actingTurnId, deletedAt: null },
      });
      if (!turnMsg) {
        throw new NotFoundException(`Turn "${actingTurnId}" not found`);
      }
      if (turnMsg.senderAgentId !== agentId) {
        throw new ForbiddenException('actingTurnId does not belong to this agent');
      }
      const card = turnMsg.card as MessageCardData | null;
      triggerMessageId = card?.triggerMessageId || turnMsg.agentRequestId || null;
    }

    if (!triggerMessageId) return null;
    const triggerMsg = await this.prisma.message.findFirst({
      where: { id: triggerMessageId, deletedAt: null },
      select: { senderUserId: true, senderAgentId: true },
    });
    if (!triggerMsg || triggerMsg.senderAgentId) return null;
    return triggerMsg.senderUserId ?? null;
  }

  async updateChannelReplyPolicyFromBotTurn(
    botAuth: BotAuthResult,
    agentId: string,
    channelRef: string,
    raw: Record<string, unknown>,
  ) {
    if (botAuth.botUserId && botAuth.botUserId !== agentId) {
      throw new ForbiddenException('Bot credential is not authorized for this agent');
    }
    const actingTurnId = typeof raw.actingTurnId === 'string' ? raw.actingTurnId.trim() : '';
    if (!actingTurnId) {
      throw new BadRequestException('actingTurnId is required for conversational policy updates');
    }
    const triggerUserId = await this.resolveTriggerUserIdForTurn(agentId, actingTurnId);
    return this.updateChannelReplyPolicy({
      agentId,
      channelRef,
      actingUserId: triggerUserId,
      orgId: null,
      raw,
      requireExplicitOwner: true,
      enforceLargePublicChannelConfirmation: true,
    });
  }
}

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  agentProfiles,
  and,
  asyncAgentTurns,
  channelMembers,
  channels,
  eq,
  isNotNull,
  isNull,
  messages,
  type AcceptUserPolicy,
  type ChatDb,
  type TriggerMode,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { ReplyPolicy } from '../policies/reply.policy.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class ReplyPolicyService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: ChatDb) {}

  private async loadProfile(agentId: string, orgId: string | null) {
    const [profile] = await this.db
      .select()
      .from(agentProfiles)
      .where(eq(agentProfiles.agentId, agentId));
    if (!profile) {
      throw new NotFoundException(`Agent "${agentId}" not found`);
    }
    if (orgId && profile.organizationId && profile.organizationId !== orgId) {
      throw new ForbiddenException('Agent belongs to a different workspace');
    }
    return profile;
  }

  private assertOwner(
    profile: typeof agentProfiles.$inferSelect,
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
    const rows = await this.db
      .select({
        member: channelMembers,
        channel: channels,
      })
      .from(channelMembers)
      .innerJoin(channels, eq(channels.id, channelMembers.channelId))
      .where(eq(channelMembers.agentId, agentId));

    const channelPolicies = rows
      .filter(({ channel }) => !channel.archived)
      .map(({ member, channel }) => ({
        channelId: channel.id,
        channelName: channel.soloTitle || channel.name || channel.id,
        channelKind: channel.kind,
        override: {
          triggerMode: member.triggerMode ?? null,
          smartGuide: member.smartGuide ?? null,
          acceptUsers: member.acceptUsers ?? null,
          autoReply: member.autoReply,
        },
        effective: ReplyPolicy.resolveEffectiveReplyPolicy({
          channelKind: channel.kind,
          member,
          profile,
        }),
      }));

    return {
      agentId: profile.agentId,
      ownerUserId: profile.ownerUserId,
      defaults: {
        defaultTriggerMode: profile.defaultTriggerMode,
        defaultSmartGuide: profile.defaultSmartGuide ?? null,
        defaultAcceptUsers: profile.defaultAcceptUsers ?? null,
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

    const patch: Partial<typeof agentProfiles.$inferInsert> = {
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
        patch.defaultAcceptUsers = null;
      } else {
        try {
          patch.defaultAcceptUsers = ReplyPolicy.parseAcceptUserPolicy(raw.defaultAcceptUsers);
        } catch (err) {
          throw new BadRequestException(err instanceof Error ? err.message : String(err));
        }
      }
    }

    await this.db
      .update(agentProfiles)
      .set(patch)
      .where(eq(agentProfiles.agentId, agentId));

    return this.getReplyPolicies(agentId, orgId);
  }

  private async resolveTargetChannel(channelRef: string, orgId: string | null) {
    const cleaned = channelRef.trim().replace(/^#/, '');
    if (!cleaned) throw new BadRequestException('Channel reference is required');

    if (UUID_RE.test(cleaned)) {
      const [row] = await this.db
        .select()
        .from(channels)
        .where(and(eq(channels.id, cleaned), eq(channels.archived, false)));
      if (!row) throw new NotFoundException(`Channel "${channelRef}" not found`);
      if (orgId && row.organizationId && row.organizationId !== orgId) {
        throw new ForbiddenException('Target channel belongs to a different workspace');
      }
      return row;
    }

    const candidates = await this.db
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.name, cleaned),
          eq(channels.archived, false),
          orgId ? eq(channels.organizationId, orgId) : undefined,
        ),
      );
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

    const [existingMember] = await this.db
      .select()
      .from(channelMembers)
      .where(
        and(
          eq(channelMembers.channelId, channel.id),
          eq(channelMembers.agentId, params.agentId),
        ),
      );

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

    const previousPolicy = ReplyPolicy.resolveEffectiveReplyPolicy({
      channelKind: channel.kind,
      member: existingMember,
      profile,
    });

    const mergedMember = {
      autoReply:
        nextTriggerMode === 'always'
          ? true
          : nextTriggerMode === 'mention' || nextTriggerMode === 'smart'
            ? false
            : (existingMember?.autoReply ?? false),
      triggerMode: nextTriggerMode !== undefined ? nextTriggerMode : (existingMember?.triggerMode ?? null),
      smartGuide: nextSmartGuide !== undefined ? nextSmartGuide : (existingMember?.smartGuide ?? null),
      acceptUsers: nextAcceptUsers !== undefined ? nextAcceptUsers : (existingMember?.acceptUsers ?? null),
    };

    const proposedPolicy = ReplyPolicy.resolveEffectiveReplyPolicy({
      channelKind: channel.kind,
      member: mergedMember,
      profile,
    });

    if (
      params.enforceLargePublicChannelConfirmation &&
      !params.raw.confirmed &&
      channel.visibility === 'public' &&
      channel.kind === 'channel' &&
      proposedPolicy.triggerMode === 'always' &&
      previousPolicy.triggerMode !== 'always'
    ) {
      const humanMembers = await this.db
        .select({ id: channelMembers.id })
        .from(channelMembers)
        .where(and(eq(channelMembers.channelId, channel.id), isNotNull(channelMembers.userId)));
      if (humanMembers.length > 10) {
        return {
          ok: false,
          requiresConfirmation: true,
          reason: `Channel #${channel.name} is a public channel with ${humanMembers.length} human members. Confirm before switching to "always".`,
          channel: { id: channel.id, name: channel.name, kind: channel.kind },
          previousPolicy,
          proposedPolicy,
        };
      }
    }

    if (existingMember) {
      await this.db
        .update(channelMembers)
        .set({
          autoReply: mergedMember.autoReply,
          triggerMode: mergedMember.triggerMode,
          smartGuide: mergedMember.smartGuide,
          acceptUsers: mergedMember.acceptUsers,
        })
        .where(eq(channelMembers.id, existingMember.id));
    } else {
      await this.db
        .insert(channelMembers)
        .values({
          channelId: channel.id,
          agentId: params.agentId,
          autoReply: mergedMember.autoReply,
          triggerMode: mergedMember.triggerMode,
          smartGuide: mergedMember.smartGuide,
          acceptUsers: mergedMember.acceptUsers,
        })
        .onConflictDoUpdate({
          target: [channelMembers.channelId, channelMembers.agentId],
          set: {
            autoReply: mergedMember.autoReply,
            triggerMode: mergedMember.triggerMode,
            smartGuide: mergedMember.smartGuide,
            acceptUsers: mergedMember.acceptUsers,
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
    const [asyncTurn] = await this.db
      .select()
      .from(asyncAgentTurns)
      .where(eq(asyncAgentTurns.id, actingTurnId));
    let triggerMessageId: string | null = null;
    if (asyncTurn) {
      if (asyncTurn.context.botId !== agentId) {
        throw new ForbiddenException('actingTurnId does not belong to this agent');
      }
      triggerMessageId = asyncTurn.context.triggerMessageId ?? null;
    } else {
      // 2. Check placeholder / settled bot message in messages table
      const [turnMsg] = await this.db
        .select()
        .from(messages)
        .where(and(eq(messages.id, actingTurnId), isNull(messages.deletedAt)));
      if (!turnMsg) {
        throw new NotFoundException(`Turn "${actingTurnId}" not found`);
      }
      if (turnMsg.senderAgentId !== agentId) {
        throw new ForbiddenException('actingTurnId does not belong to this agent');
      }
      triggerMessageId =
        turnMsg.card?.triggerMessageId ||
        turnMsg.agentRequestId ||
        null;
    }

    if (!triggerMessageId) return null;
    const [triggerMsg] = await this.db
      .select({ senderUserId: messages.senderUserId, senderAgentId: messages.senderAgentId })
      .from(messages)
      .where(and(eq(messages.id, triggerMessageId), isNull(messages.deletedAt)));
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

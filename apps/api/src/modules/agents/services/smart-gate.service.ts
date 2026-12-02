import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  agentProfiles,
  channelMembers,
  eq,
  inArray,
  messageReactions,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { EventNames } from '../../../common/events/event-names.js';
import { ReactionUpdatedEvent, type ChannelRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import { ReplyPolicy, type EffectiveReplyPolicy } from '../policies/reply.policy.js';

@Injectable()
export class SmartGateService {
  private readonly logger = new Logger(SmartGateService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly config: AppConfigService,
    private readonly messageMapper: MessageMapper,
    private readonly events: EventEmitter2,
  ) {}

  async loadChannelDispatchPolicies(params: {
    channelId: string;
    channelKind: string;
    requiresMembership: boolean;
    knownAgents: ResolvedAgent[];
    senderAgentId?: string;
    senderUserId?: string | null;
  }) {
    const channelMemberRows = await this.db
      .select()
      .from(channelMembers)
      .where(eq(channelMembers.channelId, params.channelId));
    const memberByAgentId = new Map(
      channelMemberRows
        .filter((m): m is typeof m & { agentId: string } => Boolean(m.agentId))
        .map((m) => [m.agentId, m]),
    );
    const channelAgentIds = new Set(memberByAgentId.keys());
    const knownAgentIds = params.knownAgents.map((a) => a.id);
    const profileRows = knownAgentIds.length
      ? await this.db
          .select({
            agentId: agentProfiles.agentId,
            ownerUserId: agentProfiles.ownerUserId,
            description: agentProfiles.description,
            defaultTriggerMode: agentProfiles.defaultTriggerMode,
            defaultSmartGuide: agentProfiles.defaultSmartGuide,
            defaultAcceptUsers: agentProfiles.defaultAcceptUsers,
          })
          .from(agentProfiles)
          .where(inArray(agentProfiles.agentId, knownAgentIds))
      : [];
    const profileByAgentId = new Map(profileRows.map((p) => [p.agentId, p]));
    const { policyByAgentId, acceptedAgentIds, autoReplyBotIds } = ReplyPolicy.buildChannelPolicies({
      channelKind: params.channelKind,
      requiresMembership: params.requiresMembership,
      knownAgents: params.knownAgents,
      memberByAgentId,
      profileByAgentId,
      channelAgentIds,
      senderAgentId: params.senderAgentId,
      senderUserId: params.senderUserId,
    });
    return { channelAgentIds, profileByAgentId, policyByAgentId, acceptedAgentIds, autoReplyBotIds };
  }

  async resolveSmartTargets(params: {
    channelRow: ChannelRow;
    messageId: string;
    trimmed: string;
    senderAgentId?: string;
    senderName: string;
    currentHop: number;
    mentionedOtherNames: string[];
    smartCandidates: ResolvedAgent[];
    policyByAgentId: Map<string, EffectiveReplyPolicy>;
    profileByAgentId: Map<string, { description?: string | null }>;
    recentMessages: Array<{ sender: string; role: 'human' | 'agent'; content: string }>;
  }): Promise<{ selectedTargets: ResolvedAgent[]; fallbackIds: Set<string> }> {
    const smartResult = await ReplyPolicy.resolveSmartDispatchTargets({
      channelId: params.channelRow.id,
      messageId: params.messageId,
      trimmed: params.trimmed,
      senderAgentId: params.senderAgentId,
      senderName: params.senderName,
      currentHop: params.currentHop,
      maxHops: this.config.maxAgentMentionHops,
      smartMaxResponders: this.config.smartMaxResponders,
      smartGateConfig: this.config.smartGateConfig,
      mentionedOtherNames: params.mentionedOtherNames,
      smartCandidates: params.smartCandidates,
      policyByAgentId: params.policyByAgentId,
      profileByAgentId: params.profileByAgentId,
      recentMessages: params.recentMessages,
    });

    if (smartResult.reactions.length > 0) {
      let mutated = false;
      for (const item of smartResult.reactions) {
        if (!item.emoji) continue;
        await this.db
          .insert(messageReactions)
          .values({ messageId: params.messageId, userId: item.agentId, emoji: item.emoji })
          .onConflictDoNothing();
        mutated = true;
      }
      if (mutated) {
        const updatedReactions =
          (await this.messageMapper.getReactionsForMessages([params.messageId])).get(params.messageId) || [];
        void this.events
          .emitAsync(
            EventNames.ReactionUpdated,
            new ReactionUpdatedEvent(params.channelRow, {
              messageId: params.messageId,
              reactions: updatedReactions,
            }),
          )
          .catch((err) => this.logger.warn(`Failed to broadcast smart reaction: ${err}`));
      }
    }

    return { selectedTargets: smartResult.selectedTargets, fallbackIds: smartResult.fallbackIds };
  }
}

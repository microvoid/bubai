import { Injectable } from '@nestjs/common';
import type { AcceptUserPolicy, TriggerMode } from '@buzz-botmux/db';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import {
  NO_REPLY_SENTINEL,
  SmartGatePolicy,
  type SmartGateConfig,
  type SmartGateDecision,
  type SmartGateInput,
} from './smart-gate.policy.js';

export { NO_REPLY_SENTINEL, SmartGatePolicy, type SmartGateConfig, type SmartGateDecision, type SmartGateInput };
export type { AcceptUserPolicy, TriggerMode };

export interface EffectiveReplyPolicy {
  triggerMode: TriggerMode;
  smartGuide: string | null;
  acceptUsers: AcceptUserPolicy;
  source: {
    triggerMode: 'channel' | 'legacy_auto_reply' | 'agent_default' | 'channel_kind_default';
    smartGuide: 'channel' | 'agent_default' | 'none';
    acceptUsers: 'channel' | 'agent_default' | 'default';
  };
}

export const DEFAULT_ACCEPT_USERS: AcceptUserPolicy = { mode: 'all' };

@Injectable()
export class ReplyPolicy {
  static parseTriggerMode(raw: unknown): TriggerMode {
    if (raw === 'mention' || raw === 'always' || raw === 'smart') return raw;
    throw new Error('Expected triggerMode to be one of: mention, always, smart');
  }

  static parseAcceptUserPolicy(raw: unknown): AcceptUserPolicy {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Expected acceptUsers to be an object');
    }
    const obj = raw as Record<string, unknown>;
    const mode = obj.mode;
    if (mode !== 'all' && mode !== 'owner_only' && mode !== 'allowlist') {
      throw new Error('Expected acceptUsers.mode to be one of: all, owner_only, allowlist');
    }
    const cleanIds = (val: unknown, field: string): string[] | undefined => {
      if (val === undefined || val === null) return undefined;
      if (!Array.isArray(val) || val.some((item) => typeof item !== 'string' || !item.trim())) {
        throw new Error(`Expected acceptUsers.${field} to be an array of non-empty user IDs`);
      }
      return [...new Set(val.map((s) => s.trim()))];
    };
    const allowedUserIds = cleanIds(obj.allowedUserIds, 'allowedUserIds');
    const blockedUserIds = cleanIds(obj.blockedUserIds, 'blockedUserIds');
    return {
      mode,
      ...(allowedUserIds?.length ? { allowedUserIds } : {}),
      ...(blockedUserIds?.length ? { blockedUserIds } : {}),
    };
  }

  static resolveEffectiveReplyPolicy(input: {
    channelKind?: string | null;
    member?: {
      autoReply?: boolean | null;
      triggerMode?: TriggerMode | null;
      smartGuide?: string | null;
      acceptUsers?: AcceptUserPolicy | null;
    } | null;
    profile?: {
      defaultTriggerMode?: TriggerMode | null;
      defaultSmartGuide?: string | null;
      defaultAcceptUsers?: AcceptUserPolicy | null;
    } | null;
  }): EffectiveReplyPolicy {
    const { channelKind, member, profile } = input;

    let triggerMode: TriggerMode;
    let triggerSource: EffectiveReplyPolicy['source']['triggerMode'];
    if (member?.triggerMode === 'mention' || member?.triggerMode === 'always' || member?.triggerMode === 'smart') {
      triggerMode = member.triggerMode;
      triggerSource = 'channel';
    } else if (member?.autoReply === true) {
      triggerMode = 'always';
      triggerSource = 'legacy_auto_reply';
    } else if (
      profile?.defaultTriggerMode === 'always' ||
      profile?.defaultTriggerMode === 'smart' ||
      (profile?.defaultTriggerMode === 'mention' && channelKind !== 'dm')
    ) {
      triggerMode = profile.defaultTriggerMode;
      triggerSource = 'agent_default';
    } else if (channelKind === 'dm') {
      triggerMode = 'always';
      triggerSource = 'channel_kind_default';
    } else {
      triggerMode = 'mention';
      triggerSource = 'channel_kind_default';
    }

    let smartGuide: string | null = null;
    let smartGuideSource: EffectiveReplyPolicy['source']['smartGuide'] = 'none';
    if (typeof member?.smartGuide === 'string' && member.smartGuide.trim()) {
      smartGuide = member.smartGuide.trim();
      smartGuideSource = 'channel';
    } else if (typeof profile?.defaultSmartGuide === 'string' && profile.defaultSmartGuide.trim()) {
      smartGuide = profile.defaultSmartGuide.trim();
      smartGuideSource = 'agent_default';
    }

    let acceptUsers: AcceptUserPolicy = DEFAULT_ACCEPT_USERS;
    let acceptUsersSource: EffectiveReplyPolicy['source']['acceptUsers'] = 'default';
    if (member?.acceptUsers) {
      acceptUsers = member.acceptUsers;
      acceptUsersSource = 'channel';
    } else if (profile?.defaultAcceptUsers) {
      acceptUsers = profile.defaultAcceptUsers;
      acceptUsersSource = 'agent_default';
    }

    return {
      triggerMode,
      smartGuide,
      acceptUsers,
      source: {
        triggerMode: triggerSource,
        smartGuide: smartGuideSource,
        acceptUsers: acceptUsersSource,
      },
    };
  }

  static resolveEffectiveSenderId(
    senderUserId?: string | null,
    adapterMeta?: unknown,
  ): string | null {
    if (senderUserId) return senderUserId;
    const bridge = (
      adapterMeta as { bridge?: { provider?: string; senderExternalId?: string } } | null
    )?.bridge;
    if (!bridge?.senderExternalId) return null;
    return bridge.provider
      ? `${bridge.provider}:${bridge.senderExternalId}`
      : bridge.senderExternalId;
  }

  static isUserAcceptedByPolicy(
    policy: AcceptUserPolicy,
    ctx: { senderUserId?: string | null; ownerUserId?: string | null },
  ): boolean {
    const sender = ctx.senderUserId?.trim() || '';
    if (!sender) return policy.mode === 'all';
    const colonIdx = sender.indexOf(':');
    const bareSender = colonIdx > 0 ? sender.slice(colonIdx + 1) : '';
    const matchesList = (list?: readonly string[]) =>
      Boolean(list?.includes(sender) || (bareSender && list?.includes(bareSender)));
    if (matchesList(policy.blockedUserIds)) return false;
    if (policy.mode === 'all') return true;
    if (policy.mode === 'owner_only') {
      return Boolean(ctx.ownerUserId && sender === ctx.ownerUserId);
    }
    if (ctx.ownerUserId && sender === ctx.ownerUserId) return true;
    return matchesList(policy.allowedUserIds);
  }

  static buildChannelPolicies(params: {
    channelKind: string;
    requiresMembership: boolean;
    knownAgents: ResolvedAgent[];
    memberByAgentId: Map<
      string,
      {
        autoReply?: boolean | null;
        triggerMode?: TriggerMode | null;
        smartGuide?: string | null;
        acceptUsers?: AcceptUserPolicy | null;
      }
    >;
    profileByAgentId: Map<
      string,
      {
        ownerUserId?: string | null;
        defaultTriggerMode?: TriggerMode | null;
        defaultSmartGuide?: string | null;
        defaultAcceptUsers?: AcceptUserPolicy | null;
      }
    >;
    channelAgentIds: Set<string>;
    senderAgentId?: string;
    senderUserId?: string | null;
  }): {
    policyByAgentId: Map<string, EffectiveReplyPolicy>;
    acceptedAgentIds: Set<string>;
    autoReplyBotIds: Set<string>;
  } {
    const policyByAgentId = new Map<string, EffectiveReplyPolicy>();
    const acceptedAgentIds = new Set<string>();
    const autoReplyBotIds = new Set<string>();
    for (const agent of params.knownAgents) {
      const member = params.memberByAgentId.get(agent.id);
      const profile = params.profileByAgentId.get(agent.id);
      const policy = ReplyPolicy.resolveEffectiveReplyPolicy({
        channelKind: params.channelKind,
        member,
        profile,
      });
      policyByAgentId.set(agent.id, policy);
      const userAccepted = params.senderAgentId
        ? true
        : ReplyPolicy.isUserAcceptedByPolicy(policy.acceptUsers, {
            senderUserId: params.senderUserId,
            ownerUserId: profile?.ownerUserId,
          });
      if (userAccepted) {
        acceptedAgentIds.add(agent.id);
        if (policy.triggerMode === 'always' && (params.channelAgentIds.has(agent.id) || !params.requiresMembership)) {
          autoReplyBotIds.add(agent.id);
        }
      }
    }
    return { policyByAgentId, acceptedAgentIds, autoReplyBotIds };
  }

  static isNoReplyContent = SmartGatePolicy.isNoReplyContent;
  static buildSmartFallbackInstruction = SmartGatePolicy.buildSmartFallbackInstruction;
  static recordSmartGateDecision = SmartGatePolicy.recordDecision;
  static listSmartGateDecisions = SmartGatePolicy.listDecisions;
  static markSmartBotReplied = SmartGatePolicy.markBotReplied;
  static isSmartBotInCooldown = SmartGatePolicy.isBotInCooldown;
  static isTrivialSmartMessage = SmartGatePolicy.isTrivialMessage;
  static evaluateSmartGate = SmartGatePolicy.evaluate;
  static selectSmartWinners = SmartGatePolicy.selectWinners;
  static resolveSmartDispatchTargets = SmartGatePolicy.resolveDispatchTargets;
}

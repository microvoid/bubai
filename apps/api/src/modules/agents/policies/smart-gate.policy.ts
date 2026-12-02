import { Injectable } from '@nestjs/common';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import type { EffectiveReplyPolicy } from './reply.policy.js';

export const NO_REPLY_SENTINEL = '[[NO_REPLY]]';

export interface SmartGateInput {
  channelId: string;
  messageId: string;
  agentId: string;
  agentName: string;
  description?: string | null;
  smartGuide?: string | null;
  senderRole: 'human' | 'agent';
  senderName: string;
  content: string;
  mentionedOtherBots: string[];
  currentHop: number;
  maxHops: number;
  recentMessages: Array<{ sender: string; role: 'human' | 'agent'; content: string }>;
}

export interface SmartGateDecision {
  agentId: string;
  action: 'reply' | 'skip' | 'react' | 'fallback_cli';
  confidence: number;
  emoji?: string;
  reason: string;
  latencyMs: number;
  timestamp: string;
  channelId: string;
  messageId: string;
}

export interface SmartGateConfig {
  endpoint?: string;
  apiKey?: string;
  model?: string;
  minConfidence?: number;
  elevatedMinConfidence?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const SMART_GATE_AUDIT_MAX = 200;
const smartGateAuditLog: SmartGateDecision[] = [];
const smartCooldownMap = new Map<string, number>();

@Injectable()
export class SmartGatePolicy {
  static isNoReplyContent(content: string | undefined | null): boolean {
    const trimmed = (content ?? '').trim();
    if (!trimmed) return true;
    return trimmed === NO_REPLY_SENTINEL || trimmed === 'NO_REPLY';
  }

  static buildSmartFallbackInstruction(
    smartGuide: string | null,
    ctx: { senderRole: 'human' | 'agent'; mentionedOtherBots: string[] },
  ): string {
    const parts = [
      '[Smart 自主判断模式]',
      '你正在以观察者身份阅读频道消息。请先判断这条消息是否真的需要你介入回复：',
      smartGuide
        ? `- 你的介入准则：${smartGuide}`
        : '- 仅当消息明确与你的职责相关、需要你协助排查/评审/补充关键信息时才回复；日常闲聊或无需你处理的消息请跳过。',
    ];
    if (ctx.mentionedOtherBots.length > 0) {
      parts.push(
        `- 注意：发送者已显式 @ 了其他 Bot (${ctx.mentionedOtherBots.join(', ')})，除非你的介入准则明确要求协助/评审或存在关键风险，否则不要抢答。`,
      );
    }
    if (ctx.senderRole === 'agent') {
      parts.push('- 注意：这是一条其他 Agent 发出的消息，仅在需要你评审、验收、纠偏或下游接力时才回复，不要无意义客套。');
    }
    parts.push(`- 如果判断无需回复，请只输出 ${NO_REPLY_SENTINEL} 且不要调用任何工具。`);
    return parts.join('\n');
  }

  static recordDecision(decision: SmartGateDecision): void {
    smartGateAuditLog.push(decision);
    if (smartGateAuditLog.length > SMART_GATE_AUDIT_MAX) {
      smartGateAuditLog.splice(0, smartGateAuditLog.length - SMART_GATE_AUDIT_MAX);
    }
  }

  static listDecisions(agentId: string, limit = 20): SmartGateDecision[] {
    return smartGateAuditLog
      .filter((item) => item.agentId === agentId)
      .slice(-Math.max(1, Math.min(limit, 100)))
      .reverse();
  }

  static markBotReplied(channelId: string, agentId: string, now = Date.now()): void {
    smartCooldownMap.set(`${channelId}:${agentId}`, now);
  }

  static isBotInCooldown(channelId: string, agentId: string, cooldownMs: number, now = Date.now()): boolean {
    if (cooldownMs <= 0) return false;
    const last = smartCooldownMap.get(`${channelId}:${agentId}`);
    return last !== undefined && now - last < cooldownMs;
  }

  static isTrivialMessage(content: string, hasAttachments: boolean): boolean {
    if (hasAttachments) return false;
    return content.replace(/[\s\p{P}\p{S}]+/gu, '').length === 0;
  }

  static async evaluate(input: SmartGateInput, config: SmartGateConfig = {}): Promise<SmartGateDecision> {
    const startedAt = Date.now();
    const nowIso = new Date(startedAt).toISOString();
    const elevated = input.mentionedOtherBots.length > 0 || input.senderRole === 'agent';
    const threshold = elevated ? (config.elevatedMinConfidence ?? 0.8) : (config.minConfidence ?? 0.7);

    if (!config.endpoint || !config.apiKey) {
      const decision: SmartGateDecision = {
        agentId: input.agentId,
        action: 'fallback_cli',
        confidence: 1,
        reason: 'No server smart-gate LLM configured; falling back to silent CLI self-check',
        latencyMs: Date.now() - startedAt,
        timestamp: nowIso,
        channelId: input.channelId,
        messageId: input.messageId,
      };
      SmartGatePolicy.recordDecision(decision);
      return decision;
    }

    const systemPrompt = [
      'You are a fast, low-cost message routing gate for a chat bot.',
      'Decide whether the bot should reply, skip, or react with an emoji to the latest channel message.',
      'Return ONLY a JSON object: {"action":"reply"|"skip"|"react","confidence":0.0-1.0,"emoji":"👍","reason":"brief reason"}.',
      'Be conservative: default to "skip" for casual chatter or messages already handled by others.',
      input.mentionedOtherBots.length > 0
        ? `The sender explicitly @mentioned other bot(s): ${input.mentionedOtherBots.join(', ')}. Only return "reply" if the bot's smartGuide explicitly calls for assisting/reviewing or catching a critical issue.`
        : '',
      input.senderRole === 'agent'
        ? `The sender is another agent (hop ${input.currentHop}/${input.maxHops}). Only return "reply" if review, verification, correction, or downstream handoff is genuinely needed.`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    const userPayload = {
      bot: {
        name: input.agentName,
        description: input.description || '',
        smartGuide: input.smartGuide || '',
      },
      recentMessages: input.recentMessages.slice(-8),
      latestMessage: {
        sender: input.senderName,
        role: input.senderRole,
        mentionedOtherBots: input.mentionedOtherBots,
        content: input.content,
      },
    };

    try {
      const fetchFn = config.fetchImpl ?? fetch;
      const res = await fetchFn(config.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model || 'gpt-4o-mini',
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(userPayload) },
          ],
        }),
        signal: AbortSignal.timeout(config.timeoutMs ?? 4000),
      });

      if (!res.ok) throw new Error(`Smart gate HTTP ${res.status}`);

      const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const rawText = body.choices?.[0]?.message?.content?.trim() || '{}';
      const parsed = JSON.parse(rawText) as {
        action?: string;
        confidence?: number;
        emoji?: string;
        reason?: string;
      };

      const confidence =
        typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
          ? Math.max(0, Math.min(1, parsed.confidence))
          : 0;
      let action: SmartGateDecision['action'] = 'skip';
      if (parsed.action === 'reply' && confidence >= threshold) {
        action = 'reply';
      } else if (parsed.action === 'react' && typeof parsed.emoji === 'string' && parsed.emoji.trim()) {
        action = 'react';
      }

      const decision: SmartGateDecision = {
        agentId: input.agentId,
        action,
        confidence,
        ...(action === 'react' && parsed.emoji ? { emoji: parsed.emoji.trim() } : {}),
        reason:
          typeof parsed.reason === 'string'
            ? parsed.reason
            : action === 'skip' && parsed.action === 'reply'
              ? `Confidence ${confidence} below threshold ${threshold}`
              : 'gate decision',
        latencyMs: Date.now() - startedAt,
        timestamp: nowIso,
        channelId: input.channelId,
        messageId: input.messageId,
      };
      SmartGatePolicy.recordDecision(decision);
      return decision;
    } catch (err) {
      const decision: SmartGateDecision = {
        agentId: input.agentId,
        action: 'skip',
        confidence: 0,
        reason: `Smart gate error (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        latencyMs: Date.now() - startedAt,
        timestamp: nowIso,
        channelId: input.channelId,
        messageId: input.messageId,
      };
      SmartGatePolicy.recordDecision(decision);
      return decision;
    }
  }

  static selectWinners(
    decisions: SmartGateDecision[],
    maxResponders = 1,
  ): { winners: SmartGateDecision[]; reactions: SmartGateDecision[] } {
    const replies = decisions
      .filter((d) => d.action === 'reply' || d.action === 'fallback_cli')
      .sort((a, b) => b.confidence - a.confidence);
    return {
      winners: replies.slice(0, Math.max(1, maxResponders)),
      reactions: decisions.filter((d) => d.action === 'react' && Boolean(d.emoji)),
    };
  }

  static async resolveDispatchTargets(params: {
    channelId: string;
    messageId: string;
    trimmed: string;
    senderAgentId?: string;
    senderName: string;
    currentHop: number;
    maxHops: number;
    smartMaxResponders: number;
    smartGateConfig: SmartGateConfig;
    mentionedOtherNames: string[];
    smartCandidates: ResolvedAgent[];
    policyByAgentId: Map<string, EffectiveReplyPolicy>;
    profileByAgentId: Map<string, { description?: string | null }>;
    recentMessages: Array<{ sender: string; role: 'human' | 'agent'; content: string }>;
  }): Promise<{
    selectedTargets: ResolvedAgent[];
    fallbackIds: Set<string>;
    reactions: SmartGateDecision[];
  }> {
    const decisions = await Promise.all(
      params.smartCandidates.map((agent) => {
        const policy = params.policyByAgentId.get(agent.id);
        const profile = params.profileByAgentId.get(agent.id);
        return SmartGatePolicy.evaluate(
          {
            channelId: params.channelId,
            messageId: params.messageId,
            agentId: agent.id,
            agentName: agent.name,
            description: profile?.description ?? agent.description,
            smartGuide: policy?.smartGuide,
            senderRole: params.senderAgentId ? 'agent' : 'human',
            senderName: params.senderName,
            content: params.trimmed,
            mentionedOtherBots: params.mentionedOtherNames.filter((name) => name !== agent.name),
            currentHop: params.currentHop,
            maxHops: params.maxHops,
            recentMessages: params.recentMessages,
          },
          params.smartGateConfig,
        );
      }),
    );

    const { winners, reactions } = SmartGatePolicy.selectWinners(decisions, params.smartMaxResponders);
    const candidateMap = new Map(params.smartCandidates.map((a) => [a.id, a]));
    const fallbackIds = new Set<string>();
    const selectedTargets: ResolvedAgent[] = [];

    for (const winner of winners) {
      const candidate = candidateMap.get(winner.agentId);
      if (!candidate) continue;
      SmartGatePolicy.markBotReplied(params.channelId, candidate.id);
      if (winner.action === 'fallback_cli') {
        fallbackIds.add(candidate.id);
        const policy = params.policyByAgentId.get(candidate.id);
        const fallbackGuide = SmartGatePolicy.buildSmartFallbackInstruction(policy?.smartGuide ?? null, {
          senderRole: params.senderAgentId ? 'agent' : 'human',
          mentionedOtherBots: params.mentionedOtherNames.filter((name) => name !== candidate.name),
        });
        selectedTargets.push({
          ...candidate,
          systemPrompt: [candidate.systemPrompt, fallbackGuide].filter(Boolean).join('\n\n'),
        });
      } else {
        selectedTargets.push(candidate);
      }
    }

    return { selectedTargets, fallbackIds, reactions };
  }
}

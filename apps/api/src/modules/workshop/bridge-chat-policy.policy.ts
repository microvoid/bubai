import { Injectable } from '@nestjs/common';

export type BridgeTriggerMode = 'mention' | 'all' | 'thread_no_mention';
export type BridgeReplyMode = 'interactive_card' | 'plain_text';
export type BridgeReplyTarget = 'reply_quote' | 'thread' | 'chat';
export type BridgeThreadIsolation = 'auto' | 'channel';
export type BridgeChatType = 'dm' | 'group' | 'topic_group';

export interface BridgeInstallationDefaults {
  allowNewChatsByDefault: boolean;
  groupTrigger: BridgeTriggerMode;
  replyMode: BridgeReplyMode;
  replyTarget: BridgeReplyTarget;
  threadIsolation: BridgeThreadIsolation;
  reactionsEnabled: boolean;
  contextHistoryLimit: number;
}

export interface BridgeChatPolicyOverride {
  triggerMode?: BridgeTriggerMode;
  replyMode?: BridgeReplyMode;
  replyTarget?: BridgeReplyTarget;
  threadIsolation?: BridgeThreadIsolation;
  reactionsEnabled?: boolean;
  contextHistoryLimit?: number;
  systemPromptAppend?: string;
}

export interface BridgeChatPolicyPatch {
  triggerMode?: BridgeTriggerMode | 'inherit' | null;
  replyMode?: BridgeReplyMode | 'inherit' | null;
  replyTarget?: BridgeReplyTarget | 'inherit' | null;
  threadIsolation?: BridgeThreadIsolation | 'inherit' | null;
  reactionsEnabled?: boolean | null;
  contextHistoryLimit?: number | null;
  systemPromptAppend?: string | null;
}

export interface ResolvedBridgeChatPolicy {
  triggerMode: BridgeTriggerMode;
  replyMode: BridgeReplyMode;
  replyTarget: BridgeReplyTarget;
  threadIsolation: BridgeThreadIsolation;
  reactionsEnabled: boolean;
  contextHistoryLimit: number;
  systemPromptAppend: string;
}

const DEFAULT_CONTEXT_HISTORY_LIMIT = 15;
const MAX_CONTEXT_HISTORY_LIMIT = 30;
const MAX_SYSTEM_PROMPT_APPEND_CHARS = 2000;

@Injectable()
export class BridgeChatPolicy {
  static parseJsonObject(input: string | Record<string, unknown> | null | undefined): Record<string, unknown> {
    if (!input) return {};
    if (typeof input === 'string') {
      try {
        const parsed = JSON.parse(input) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      } catch {
        return {};
      }
    }
    return typeof input === 'object' && !Array.isArray(input) ? input : {};
  }

  private static parseTriggerMode(raw: unknown): BridgeTriggerMode | undefined {
    if (raw === 'mention' || raw === 'all' || raw === 'thread_no_mention') return raw;
    return undefined;
  }

  private static parseReplyMode(raw: unknown): BridgeReplyMode | undefined {
    if (raw === 'interactive_card' || raw === 'plain_text') return raw;
    return undefined;
  }

  private static parseReplyTarget(raw: unknown): BridgeReplyTarget | undefined {
    if (raw === 'reply_quote' || raw === 'thread' || raw === 'chat') return raw;
    return undefined;
  }

  private static parseThreadIsolation(raw: unknown): BridgeThreadIsolation | undefined {
    if (raw === 'auto' || raw === 'channel') return raw;
    return undefined;
  }

  private static parseContextHistoryLimit(raw: unknown): number | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(num)) return undefined;
    return Math.max(0, Math.min(MAX_CONTEXT_HISTORY_LIMIT, Math.floor(num)));
  }

  private static parseSystemPromptAppend(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim().slice(0, MAX_SYSTEM_PROMPT_APPEND_CHARS);
    return trimmed.length > 0 ? trimmed : undefined;
  }

  static parseInstallationDefaults(
    configInput: string | Record<string, unknown> | null | undefined,
  ): BridgeInstallationDefaults {
    const rec = BridgeChatPolicy.parseJsonObject(configInput);
    return {
      allowNewChatsByDefault: rec.allowNewChatsByDefault !== false,
      groupTrigger: BridgeChatPolicy.parseTriggerMode(rec.groupTrigger) ?? 'mention',
      replyMode: BridgeChatPolicy.parseReplyMode(rec.replyMode) ?? 'interactive_card',
      replyTarget: BridgeChatPolicy.parseReplyTarget(rec.replyTarget) ?? 'reply_quote',
      threadIsolation: BridgeChatPolicy.parseThreadIsolation(rec.threadIsolation) ?? 'auto',
      reactionsEnabled: rec.reactionsEnabled !== false,
      contextHistoryLimit:
        BridgeChatPolicy.parseContextHistoryLimit(rec.contextHistoryLimit) ??
        DEFAULT_CONTEXT_HISTORY_LIMIT,
    };
  }

  static parseChatPolicyOverride(
    policyInput: string | Record<string, unknown> | null | undefined,
  ): BridgeChatPolicyOverride {
    const rec = BridgeChatPolicy.parseJsonObject(policyInput);
    const out: BridgeChatPolicyOverride = {};
    const triggerMode = BridgeChatPolicy.parseTriggerMode(rec.triggerMode);
    if (triggerMode) out.triggerMode = triggerMode;
    const replyMode = BridgeChatPolicy.parseReplyMode(rec.replyMode);
    if (replyMode) out.replyMode = replyMode;
    const replyTarget = BridgeChatPolicy.parseReplyTarget(rec.replyTarget);
    if (replyTarget) out.replyTarget = replyTarget;
    const threadIsolation = BridgeChatPolicy.parseThreadIsolation(rec.threadIsolation);
    if (threadIsolation) out.threadIsolation = threadIsolation;
    if (typeof rec.reactionsEnabled === 'boolean') out.reactionsEnabled = rec.reactionsEnabled;
    const contextHistoryLimit = BridgeChatPolicy.parseContextHistoryLimit(rec.contextHistoryLimit);
    if (contextHistoryLimit !== undefined) out.contextHistoryLimit = contextHistoryLimit;
    const systemPromptAppend = BridgeChatPolicy.parseSystemPromptAppend(rec.systemPromptAppend);
    if (systemPromptAppend) out.systemPromptAppend = systemPromptAppend;
    return out;
  }

  static mergeChatPolicyOverride(
    existingInput: string | Record<string, unknown> | null | undefined,
    patch: BridgeChatPolicyPatch,
  ): BridgeChatPolicyOverride {
    const next: BridgeChatPolicyOverride = {
      ...BridgeChatPolicy.parseChatPolicyOverride(existingInput),
    };
    if ('triggerMode' in patch) {
      const parsed = BridgeChatPolicy.parseTriggerMode(patch.triggerMode);
      if (parsed) next.triggerMode = parsed;
      else delete next.triggerMode;
    }
    if ('replyMode' in patch) {
      const parsed = BridgeChatPolicy.parseReplyMode(patch.replyMode);
      if (parsed) next.replyMode = parsed;
      else delete next.replyMode;
    }
    if ('replyTarget' in patch) {
      const parsed = BridgeChatPolicy.parseReplyTarget(patch.replyTarget);
      if (parsed) next.replyTarget = parsed;
      else delete next.replyTarget;
    }
    if ('threadIsolation' in patch) {
      const parsed = BridgeChatPolicy.parseThreadIsolation(patch.threadIsolation);
      if (parsed) next.threadIsolation = parsed;
      else delete next.threadIsolation;
    }
    if ('reactionsEnabled' in patch) {
      if (typeof patch.reactionsEnabled === 'boolean') next.reactionsEnabled = patch.reactionsEnabled;
      else delete next.reactionsEnabled;
    }
    if ('contextHistoryLimit' in patch) {
      const parsed = BridgeChatPolicy.parseContextHistoryLimit(patch.contextHistoryLimit);
      if (parsed !== undefined) next.contextHistoryLimit = parsed;
      else delete next.contextHistoryLimit;
    }
    if ('systemPromptAppend' in patch) {
      const parsed = BridgeChatPolicy.parseSystemPromptAppend(patch.systemPromptAppend);
      if (parsed) next.systemPromptAppend = parsed;
      else delete next.systemPromptAppend;
    }
    return next;
  }

  static resolveEffectivePolicy(
    installationConfig: string | Record<string, unknown> | null | undefined,
    bindingPolicy?: string | Record<string, unknown> | null,
  ): ResolvedBridgeChatPolicy {
    const defaults = BridgeChatPolicy.parseInstallationDefaults(installationConfig);
    const override = BridgeChatPolicy.parseChatPolicyOverride(bindingPolicy);
    return {
      triggerMode: override.triggerMode ?? defaults.groupTrigger,
      replyMode: override.replyMode ?? defaults.replyMode,
      replyTarget: override.replyTarget ?? defaults.replyTarget,
      threadIsolation: override.threadIsolation ?? defaults.threadIsolation,
      reactionsEnabled: override.reactionsEnabled ?? defaults.reactionsEnabled,
      contextHistoryLimit: override.contextHistoryLimit ?? defaults.contextHistoryLimit,
      systemPromptAppend: override.systemPromptAppend ?? '',
    };
  }

  static normalizeChatType(raw: unknown): BridgeChatType {
    if (raw === 'dm' || raw === 'p2p') return 'dm';
    if (raw === 'topic_group' || raw === 'topic') return 'topic_group';
    return 'group';
  }

  static mergeObservedChatType(current: string | null | undefined, incoming: unknown): BridgeChatType {
    if (incoming === undefined || incoming === null) {
      return BridgeChatPolicy.normalizeChatType(current);
    }
    const next = BridgeChatPolicy.normalizeChatType(incoming);
    if (current === 'topic_group' && next === 'group') return 'topic_group';
    return next;
  }

  static resolveDefaultEnabled(
    chatType: BridgeChatType,
    installationConfig: string | Record<string, unknown> | null | undefined,
  ): boolean {
    if (chatType === 'dm') return true;
    return BridgeChatPolicy.parseInstallationDefaults(installationConfig).allowNewChatsByDefault;
  }

  static shouldTriggerBot(params: {
    chatType?: string | null;
    mentionedBot?: boolean;
    triggerMode: BridgeTriggerMode;
    externalThreadId?: string | null;
    externalRootId?: string | null;
    externalParentId?: string | null;
  }): boolean {
    if (params.chatType === 'dm') return true;
    if (params.chatType === undefined && params.mentionedBot === undefined) return true;
    if (params.triggerMode === 'all') return true;
    if (params.mentionedBot === true) return true;
    if (params.triggerMode === 'thread_no_mention') {
      return Boolean(
        params.externalThreadId?.trim() ||
          params.externalRootId?.trim() ||
          params.externalParentId?.trim(),
      );
    }
    return false;
  }

  static buildIsolatedBridgeChannelName(
    provider: string,
    installationId: string,
    externalChatId: string,
    suffix?: string,
  ): string {
    const cleanProvider = provider.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'im';
    const instPrefix = installationId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'inst';
    const chatPart = externalChatId.trim().slice(0, 64) || 'chat';
    const tail = suffix ? `-${suffix}` : '';
    return `[bridge:${cleanProvider}] ${instPrefix}:${chatPart}${tail}`;
  }

  static extractSystemPromptAppend(adapterMeta: unknown): string | undefined {
    const raw = (adapterMeta as { bridge?: { systemPromptAppend?: unknown } } | null)?.bridge
      ?.systemPromptAppend;
    return BridgeChatPolicy.parseSystemPromptAppend(raw);
  }
}

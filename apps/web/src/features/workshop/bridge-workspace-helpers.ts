import {
  serializeBridgeChatTitle,
  serializeMessagePreview,
  type BridgeChatTitleLabels,
  type MessagePreviewLabels,
} from '@bubx/bot-adapters/workshop';
import type { ChatMessage, Participant } from '../messages/types';
import type {
  BridgeBotStatus,
  BridgeChatType,
  BridgeReplyMode,
  BridgeReplyTarget,
  BridgeThreadIsolation,
  BridgeTriggerMode,
  WorkshopBridgeBinding,
  WorkshopBridgeBindingPatch,
  WorkshopBridgeChatPolicy,
  WorkshopBridgeMessage,
  WorkshopInstallation,
  WorkshopPluginManifest,
} from './types';

export type BridgeUnavailableBotStatus = 'offline' | 'archived' | 'missing';

export interface EffectiveBridgeBotDisplay {
  botId: string | null;
  name: string | null;
  status: BridgeBotStatus | null;
  unavailableStatus: BridgeUnavailableBotStatus | null;
  hasCustomOverride: boolean;
  canResetToDefault: boolean;
}

export interface BridgeBotSelectLabels {
  inheritOption: (value: string) => string;
  botUnset: string;
  optionWithStatus: (name: string, status: BridgeUnavailableBotStatus) => string;
}

export const INHERIT_SENTINEL = '__inherit__';
export const BRIDGE_CONTEXT_HISTORY_MIN = 0;
export const BRIDGE_CONTEXT_HISTORY_MAX = 30;
export const BRIDGE_SYSTEM_PROMPT_MAX_CHARS = 2000;
export const DEFAULT_BRIDGE_CONTEXT_HISTORY_LIMIT = 15;

export interface BridgeInstallationDefaultsView {
  allowNewChatsByDefault: boolean;
  groupTrigger: BridgeTriggerMode;
  replyMode: BridgeReplyMode;
  replyTarget: BridgeReplyTarget;
  threadIsolation: BridgeThreadIsolation;
  reactionsEnabled: boolean;
  contextHistoryLimit: number;
  defaultBotId: string | null;
}

export interface BridgePolicyFormState {
  botId: string;
  triggerMode: string;
  replyMode: string;
  replyTarget: string;
  threadIsolation: string;
  reactionsEnabled: string;
  contextHistoryLimit: string;
  systemPromptAppend: string;
}

function isTriggerMode(value: unknown): value is BridgeTriggerMode {
  return value === 'mention' || value === 'all' || value === 'thread_no_mention';
}

function isReplyMode(value: unknown): value is BridgeReplyMode {
  return value === 'interactive_card' || value === 'plain_text';
}

function isReplyTarget(value: unknown): value is BridgeReplyTarget {
  return value === 'reply_quote' || value === 'thread' || value === 'chat';
}

function isThreadIsolation(value: unknown): value is BridgeThreadIsolation {
  return value === 'auto' || value === 'channel';
}

export function normalizeContextHistoryInput(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const str = typeof raw === 'string' ? raw.trim() : String(raw).trim();
  if (!str) return null;
  const parsed = Number(str);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(
    BRIDGE_CONTEXT_HISTORY_MIN,
    Math.min(BRIDGE_CONTEXT_HISTORY_MAX, Math.floor(parsed)),
  );
}

export function resolveBridgeInstallationDefaults(
  installation: Pick<WorkshopInstallation, 'config' | 'botId'>,
): BridgeInstallationDefaultsView {
  const cfg = installation.config ?? {};
  const contextHistoryLimit =
    normalizeContextHistoryInput(cfg.contextHistoryLimit) ??
    DEFAULT_BRIDGE_CONTEXT_HISTORY_LIMIT;
  const configBotId =
    typeof cfg.botId === 'string' && cfg.botId.trim() ? cfg.botId.trim() : null;

  return {
    allowNewChatsByDefault: cfg.allowNewChatsByDefault !== false,
    groupTrigger: isTriggerMode(cfg.groupTrigger) ? cfg.groupTrigger : 'mention',
    replyMode: isReplyMode(cfg.replyMode) ? cfg.replyMode : 'interactive_card',
    replyTarget: isReplyTarget(cfg.replyTarget) ? cfg.replyTarget : 'thread',
    threadIsolation: isThreadIsolation(cfg.threadIsolation) ? cfg.threadIsolation : 'auto',
    reactionsEnabled: cfg.reactionsEnabled !== false,
    contextHistoryLimit,
    defaultBotId: installation.botId ?? configBotId,
  };
}

export function createPolicyFormState(
  binding: Pick<WorkshopBridgeBinding, 'botId' | 'policy'>,
): BridgePolicyFormState {
  const policy: WorkshopBridgeChatPolicy = binding.policy ?? {};
  return {
    botId: binding.botId?.trim() || INHERIT_SENTINEL,
    triggerMode: policy.triggerMode ?? INHERIT_SENTINEL,
    replyMode: policy.replyMode ?? INHERIT_SENTINEL,
    replyTarget: policy.replyTarget ?? INHERIT_SENTINEL,
    threadIsolation: policy.threadIsolation ?? INHERIT_SENTINEL,
    reactionsEnabled:
      typeof policy.reactionsEnabled === 'boolean'
        ? policy.reactionsEnabled
          ? 'true'
          : 'false'
        : INHERIT_SENTINEL,
    contextHistoryLimit:
      typeof policy.contextHistoryLimit === 'number'
        ? String(policy.contextHistoryLimit)
        : '',
    systemPromptAppend: policy.systemPromptAppend ?? '',
  };
}

export function createResetPolicyFormState(): BridgePolicyFormState {
  return {
    botId: INHERIT_SENTINEL,
    triggerMode: INHERIT_SENTINEL,
    replyMode: INHERIT_SENTINEL,
    replyTarget: INHERIT_SENTINEL,
    threadIsolation: INHERIT_SENTINEL,
    reactionsEnabled: INHERIT_SENTINEL,
    contextHistoryLimit: '',
    systemPromptAppend: '',
  };
}

export function buildBindingPolicyPatch(
  form: BridgePolicyFormState,
): Pick<WorkshopBridgeBindingPatch, 'botId' | 'policy'> {
  const botId =
    form.botId === INHERIT_SENTINEL || !form.botId.trim() ? null : form.botId.trim();
  const triggerMode = isTriggerMode(form.triggerMode) ? form.triggerMode : 'inherit';
  const replyMode = isReplyMode(form.replyMode) ? form.replyMode : 'inherit';
  const replyTarget = isReplyTarget(form.replyTarget) ? form.replyTarget : 'inherit';
  const threadIsolation = isThreadIsolation(form.threadIsolation)
    ? form.threadIsolation
    : 'inherit';
  const reactionsEnabled =
    form.reactionsEnabled === 'true'
      ? true
      : form.reactionsEnabled === 'false'
        ? false
        : null;
  const contextHistoryLimit = normalizeContextHistoryInput(form.contextHistoryLimit);
  const trimmedPrompt = form.systemPromptAppend
    .trim()
    .slice(0, BRIDGE_SYSTEM_PROMPT_MAX_CHARS);

  return {
    botId,
    policy: {
      triggerMode,
      replyMode,
      replyTarget,
      threadIsolation,
      reactionsEnabled,
      contextHistoryLimit,
      systemPromptAppend: trimmedPrompt.length > 0 ? trimmedPrompt : null,
    },
  };
}

export function isPolicyFormDirty(
  form: BridgePolicyFormState,
  binding: Pick<WorkshopBridgeBinding, 'botId' | 'policy'>,
): boolean {
  const currentPatch = buildBindingPolicyPatch(form);
  const baselinePatch = buildBindingPolicyPatch(createPolicyFormState(binding));
  return JSON.stringify(currentPatch) !== JSON.stringify(baselinePatch);
}

export type BridgeBindingStatusFilter = 'all' | 'enabled' | 'paused';

export function countBindingPolicyOverrides(
  binding: Pick<WorkshopBridgeBinding, 'botId' | 'policy'>,
): number {
  const policy = binding.policy ?? {};
  let count = 0;
  if (binding.botId) count += 1;
  if (policy.triggerMode) count += 1;
  if (policy.replyMode) count += 1;
  if (policy.replyTarget) count += 1;
  if (policy.threadIsolation) count += 1;
  if (typeof policy.reactionsEnabled === 'boolean') count += 1;
  if (typeof policy.contextHistoryLimit === 'number') count += 1;
  if (policy.systemPromptAppend && policy.systemPromptAppend.trim().length > 0) count += 1;
  return count;
}

export function countAdvancedPolicyOverrides(
  binding: Pick<WorkshopBridgeBinding, 'policy'> | null | undefined,
): number {
  const policy = binding?.policy ?? {};
  let count = 0;
  if (policy.threadIsolation) count += 1;
  if (typeof policy.reactionsEnabled === 'boolean') count += 1;
  if (typeof policy.contextHistoryLimit === 'number') count += 1;
  if (policy.systemPromptAppend && policy.systemPromptAppend.trim().length > 0) count += 1;
  return count;
}

export function countAdvancedFormOverrides(form: BridgePolicyFormState): number {
  let count = 0;
  if (form.threadIsolation !== INHERIT_SENTINEL) count += 1;
  if (form.reactionsEnabled !== INHERIT_SENTINEL) count += 1;
  if (normalizeContextHistoryInput(form.contextHistoryLimit) !== null) count += 1;
  if (form.systemPromptAppend.trim().length > 0) count += 1;
  return count;
}

export function resolveEffectiveBindingPolicy(
  binding: Pick<WorkshopBridgeBinding, 'botId' | 'effectiveBotId' | 'policy' | 'resolvedPolicy'>,
  defaults: BridgeInstallationDefaultsView,
): {
  botId: string | null;
  triggerMode: BridgeTriggerMode;
  replyMode: BridgeReplyMode;
  replyTarget: BridgeReplyTarget;
  threadIsolation: BridgeThreadIsolation;
  reactionsEnabled: boolean;
  contextHistoryLimit: number;
  systemPromptAppend: string;
} {
  const policy = binding.policy ?? {};
  const resolved = binding.resolvedPolicy;
  return {
    botId: binding.effectiveBotId ?? binding.botId ?? defaults.defaultBotId,
    triggerMode: resolved?.triggerMode ?? policy.triggerMode ?? defaults.groupTrigger,
    replyMode: resolved?.replyMode ?? policy.replyMode ?? defaults.replyMode,
    replyTarget: resolved?.replyTarget ?? policy.replyTarget ?? defaults.replyTarget,
    threadIsolation: resolved?.threadIsolation ?? policy.threadIsolation ?? defaults.threadIsolation,
    reactionsEnabled:
      typeof resolved?.reactionsEnabled === 'boolean'
        ? resolved.reactionsEnabled
        : typeof policy.reactionsEnabled === 'boolean'
          ? policy.reactionsEnabled
          : defaults.reactionsEnabled,
    contextHistoryLimit:
      typeof resolved?.contextHistoryLimit === 'number'
        ? resolved.contextHistoryLimit
        : typeof policy.contextHistoryLimit === 'number'
          ? policy.contextHistoryLimit
          : defaults.contextHistoryLimit,
    systemPromptAppend: resolved?.systemPromptAppend ?? policy.systemPromptAppend ?? '',
  };
}

export function normalizeBridgeChatType(chatType: string | null | undefined): BridgeChatType {
  if (chatType === 'dm' || chatType === 'p2p') return 'dm';
  if (chatType === 'topic_group' || chatType === 'topic') return 'topic_group';
  return 'group';
}

export function resolveBridgeChatDisplayTitle(
  binding: Pick<
    WorkshopBridgeBinding,
    'externalChatId' | 'externalChatName' | 'chatType' | 'participantNames' | 'fallbackTopic' | 'lastMessagePreview'
  >,
  labels?: BridgeChatTitleLabels,
): string {
  return serializeBridgeChatTitle(
    {
      externalChatId: binding.externalChatId,
      externalChatName: binding.externalChatName,
      chatType: binding.chatType,
      participantNames: binding.participantNames,
      fallbackTopic: binding.fallbackTopic,
      lastMessagePreview: binding.lastMessagePreview,
    },
    labels,
  );
}

export function resolveBridgePreviewText(
  binding: Pick<WorkshopBridgeBinding, 'lastMessagePreview'>,
  labels?: MessagePreviewLabels,
): string | null {
  return serializeMessagePreview(binding.lastMessagePreview, {
    maxLength: 140,
    labels,
  });
}

export function hasRunningTurnInMessages(
  messages: readonly Pick<ChatMessage, 'card' | 'replyPreviews'>[],
): boolean {
  for (const msg of messages) {
    if (msg.card?.status === 'running' || msg.card?.status === 'waiting_approval') {
      return true;
    }
    if (
      msg.replyPreviews?.some(
        (reply) =>
          reply.card?.status === 'running' || reply.card?.status === 'waiting_approval',
      )
    ) {
      return true;
    }
  }
  return false;
}

export function adaptBridgeMessageForRow(
  msg: WorkshopBridgeMessage,
  agentNameById: ReadonlyMap<string, string>,
  participantMap: ReadonlyMap<string, Participant>,
  fallbackHumanName: string,
): { msg: ChatMessage; sender: Participant | undefined } {
  const { senderName, bodyContent } = resolveBridgeMessageDisplay(
    msg,
    agentNameById,
    fallbackHumanName,
  );

  if (msg.senderRole === 'agent') {
    const existing = participantMap.get(msg.senderId);
    const sender: Participant = existing ?? {
      id: msg.senderId,
      name: senderName,
      role: 'agent',
      status: 'offline',
    };
    return {
      msg: { ...msg, content: bodyContent },
      sender,
    };
  }

  const bridgeMeta = (
    msg.adapterMeta as {
      bridge?: { senderExternalId?: unknown; senderName?: unknown };
    } | undefined
  )?.bridge;
  const senderExtId =
    typeof bridgeMeta?.senderExternalId === 'string' && bridgeMeta.senderExternalId.trim()
      ? bridgeMeta.senderExternalId.trim()
      : null;
  const knownHuman =
    !senderExtId && msg.senderId !== 'u-owner'
      ? participantMap.get(msg.senderId)
      : undefined;

  if (knownHuman && knownHuman.role === 'human' && !bridgeMeta?.senderName) {
    return {
      msg: { ...msg, content: bodyContent },
      sender: knownHuman,
    };
  }

  // Give each external human a stable synthetic senderId so consecutive messages from
  // different external participants are NEVER merged together by continuesMessageGroup.
  const syntheticSenderId = senderExtId
    ? `bridge-ext:${senderExtId}`
    : `bridge-name:${senderName}`;

  return {
    msg: {
      ...msg,
      senderId: syntheticSenderId,
      content: bodyContent,
    },
    sender: {
      id: syntheticSenderId,
      name: senderName,
      role: 'human',
      status: 'online',
    },
  };
}

export function filterBridgeBindings(
  bindings: readonly WorkshopBridgeBinding[],
  query: string,
  agentNameById?: ReadonlyMap<string, string>,
  statusFilter: BridgeBindingStatusFilter = 'all',
  titleLabels?: BridgeChatTitleLabels,
): WorkshopBridgeBinding[] {
  const statusFiltered =
    statusFilter === 'enabled'
      ? bindings.filter((b) => b.enabled)
      : statusFilter === 'paused'
        ? bindings.filter((b) => !b.enabled)
        : bindings;

  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...statusFiltered];
  return statusFiltered.filter((b) => {
    const botName =
      b.effectiveBotName?.trim() ||
      (b.effectiveBotId ? (agentNameById?.get(b.effectiveBotId) ?? '') : '');
    const displayTitle = resolveBridgeChatDisplayTitle(b, titleLabels).toLowerCase();
    const preview = (resolveBridgePreviewText(b, titleLabels?.previewLabels) ?? '').toLowerCase();
    const participants = (b.participantNames ?? []).join(' ').toLowerCase();
    return (
      displayTitle.includes(normalized) ||
      (b.externalChatName ?? '').toLowerCase().includes(normalized) ||
      b.externalChatId.toLowerCase().includes(normalized) ||
      participants.includes(normalized) ||
      preview.includes(normalized) ||
      (b.lastMessagePreview ?? '').toLowerCase().includes(normalized) ||
      (b.effectiveBotId ?? '').toLowerCase().includes(normalized) ||
      botName.toLowerCase().includes(normalized)
    );
  });
}

export function resolveNextBindingId(
  bindings: readonly Pick<WorkshopBridgeBinding, 'id'>[],
  currentId: string | null,
  direction: 'next' | 'prev',
): string | null {
  if (bindings.length === 0) return null;
  const currentIndex = currentId
    ? bindings.findIndex((item) => item.id === currentId)
    : -1;
  if (currentIndex === -1) {
    return direction === 'next' ? bindings[0].id : bindings[bindings.length - 1].id;
  }
  const nextIndex = Math.max(
    0,
    Math.min(bindings.length - 1, currentIndex + (direction === 'next' ? 1 : -1)),
  );
  return bindings[nextIndex].id;
}

export function resolveBridgeMessageDisplay(
  msg: Pick<WorkshopBridgeMessage, 'senderId' | 'senderRole' | 'content' | 'adapterMeta'>,
  agentNameById: ReadonlyMap<string, string>,
  fallbackHumanName: string,
): { senderName: string; bodyContent: string } {
  const rawContent = msg.content ?? '';
  if (msg.senderRole === 'agent') {
    return {
      senderName: agentNameById.get(msg.senderId) ?? msg.senderId,
      bodyContent: rawContent,
    };
  }

  const bridgeMeta = (
    msg.adapterMeta as { bridge?: { senderName?: unknown } } | undefined
  )?.bridge;
  const metaSenderName =
    typeof bridgeMeta?.senderName === 'string' && bridgeMeta.senderName.trim()
      ? bridgeMeta.senderName.trim()
      : null;

  if (metaSenderName) {
    const prefix = `[${metaSenderName}] `;
    if (rawContent.startsWith(prefix) && rawContent.length > prefix.length) {
      return {
        senderName: metaSenderName,
        bodyContent: rawContent.slice(prefix.length),
      };
    }
    return { senderName: metaSenderName, bodyContent: rawContent };
  }

  const bracketMatch = /^\[([^\]\n]{1,64})\]\s+([\s\S]+)$/.exec(rawContent);
  if (bracketMatch) {
    return {
      senderName: bracketMatch[1].trim(),
      bodyContent: bracketMatch[2],
    };
  }

  return {
    senderName: fallbackHumanName,
    bodyContent: rawContent,
  };
}

export function isImBridgeWorkspaceTarget(
  plugin: Pick<WorkshopPluginManifest, 'category'> | null | undefined,
  installation: WorkshopInstallation | null | undefined,
): boolean {
  return Boolean(plugin && installation && plugin.category === 'im-bridge');
}

export function resolveCustomChatBotId(
  binding: Pick<WorkshopBridgeBinding, 'botId'>,
  defaults: Pick<BridgeInstallationDefaultsView, 'defaultBotId'>,
): string | null {
  const explicitBotId = binding.botId?.trim() || null;
  if (!explicitBotId || explicitBotId === defaults.defaultBotId) {
    return null;
  }
  return explicitBotId;
}

export function isBridgeUnavailableBotStatus(
  status: BridgeBotStatus | null | undefined,
): status is BridgeUnavailableBotStatus {
  return status === 'offline' || status === 'archived' || status === 'missing';
}

export function resolveEffectiveBotDisplay(
  binding: Pick<
    WorkshopBridgeBinding,
    'botId' | 'effectiveBotId' | 'effectiveBotName' | 'effectiveBotStatus'
  >,
  defaults: Pick<BridgeInstallationDefaultsView, 'defaultBotId'>,
  participantById: ReadonlyMap<string, Pick<Participant, 'id' | 'name' | 'status' | 'archived'>>,
): EffectiveBridgeBotDisplay {
  const botId =
    binding.effectiveBotId?.trim() ||
    binding.botId?.trim() ||
    defaults.defaultBotId?.trim() ||
    null;
  const participant = botId ? participantById.get(botId) : undefined;
  const name = binding.effectiveBotName?.trim() || participant?.name?.trim() || botId;

  let status: BridgeBotStatus | null = null;
  if (
    binding.effectiveBotStatus === 'online' ||
    binding.effectiveBotStatus === 'offline' ||
    binding.effectiveBotStatus === 'archived' ||
    binding.effectiveBotStatus === 'missing'
  ) {
    status = binding.effectiveBotStatus;
  } else if (participant) {
    if (participant.archived) status = 'archived';
    else status = participant.status === 'offline' ? 'offline' : 'online';
  }

  const unavailableStatus = isBridgeUnavailableBotStatus(status) ? status : null;
  const hasCustomOverride = resolveCustomChatBotId(binding, defaults) !== null;
  const canResetToDefault = Boolean(hasCustomOverride && defaults.defaultBotId?.trim());

  return {
    botId,
    name,
    status,
    unavailableStatus,
    hasCustomOverride,
    canResetToDefault,
  };
}

export function buildBridgeBotSelectOptions(params: {
  agents: readonly Pick<Participant, 'id' | 'name' | 'status' | 'archived'>[];
  defaults: Pick<BridgeInstallationDefaultsView, 'defaultBotId'>;
  bindings: readonly Pick<
    WorkshopBridgeBinding,
    'botId' | 'effectiveBotId' | 'effectiveBotName' | 'effectiveBotStatus'
  >[];
  selectedBinding: Pick<
    WorkshopBridgeBinding,
    'botId' | 'effectiveBotId' | 'effectiveBotName' | 'effectiveBotStatus'
  > | null;
  currentFormBotId: string;
  labels: BridgeBotSelectLabels;
}): Array<{ value: string; label: string }> {
  const { agents, defaults, bindings, selectedBinding, currentFormBotId, labels } = params;
  const formatAgentOption = (
    agent: Pick<Participant, 'name' | 'status' | 'archived'>,
  ): string => {
    if (agent.archived) return labels.optionWithStatus(agent.name, 'archived');
    if (agent.status === 'offline') return labels.optionWithStatus(agent.name, 'offline');
    return agent.name;
  };

  let defaultBotLabel = labels.botUnset;
  if (defaults.defaultBotId) {
    const defaultAgent = agents.find((a) => a.id === defaults.defaultBotId);
    if (defaultAgent) {
      defaultBotLabel = formatAgentOption(defaultAgent);
    } else {
      const inheritedBinding =
        (selectedBinding &&
        !selectedBinding.botId &&
        selectedBinding.effectiveBotId === defaults.defaultBotId
          ? selectedBinding
          : null) ??
        bindings.find(
          (b) => !b.botId && b.effectiveBotId === defaults.defaultBotId,
        );
      const fallbackName =
        inheritedBinding?.effectiveBotName?.trim() || defaults.defaultBotId;
      defaultBotLabel = isBridgeUnavailableBotStatus(inheritedBinding?.effectiveBotStatus)
        ? labels.optionWithStatus(fallbackName, inheritedBinding!.effectiveBotStatus)
        : fallbackName;
    }
  }

  const options: Array<{ value: string; label: string }> = [
    {
      value: INHERIT_SENTINEL,
      label: labels.inheritOption(defaultBotLabel),
    },
    ...agents.map((agent) => ({
      value: agent.id,
      label: formatAgentOption(agent),
    })),
  ];

  if (
    currentFormBotId !== INHERIT_SENTINEL &&
    !options.some((opt) => opt.value === currentFormBotId)
  ) {
    const matchedBinding =
      selectedBinding?.botId === currentFormBotId ? selectedBinding : null;
    const fallbackName =
      matchedBinding?.effectiveBotName?.trim() || currentFormBotId;
    const fallbackStatus: BridgeUnavailableBotStatus = isBridgeUnavailableBotStatus(
      matchedBinding?.effectiveBotStatus,
    )
      ? matchedBinding!.effectiveBotStatus
      : 'missing';
    options.push({
      value: currentFormBotId,
      label: labels.optionWithStatus(fallbackName, fallbackStatus),
    });
  }

  return options;
}

export function shouldAutoOpenPolicyPanel(
  _binding?: Pick<WorkshopBridgeBinding, 'messageCount'> | null,
): boolean {
  return false;
}

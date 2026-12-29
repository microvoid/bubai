import { Injectable, Logger } from '@nestjs/common';
import type { TurnReactionChangedPayload } from '../../common/events/domain-events.js';
import type { FeishuApiClient, FeishuCredentials } from './feishu-media.service.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import type {
  ImBridgeAdapter,
  ImBridgeInstallationContext,
  ImBridgePermissionWarning,
} from './im-bridge-adapter.interface.js';

export interface ResolvedBridgeReactionTarget {
  adapter: ImBridgeAdapter;
  installation: ImBridgeInstallationContext & { enabled: boolean };
  externalMessageId: string;
  externalChatId?: string | null;
  reactionsEnabled?: boolean;
}

interface ReactionQueueState {
  chain: Promise<void>;
  generation: number;
  inFlight: number;
  workingReactionId: string | null;
  workingEmoji: string | null;
  settledReactionId: string | null;
  settledEmoji: string | null;
  settledStatus: string | null;
  updatedAt: number;
}

const REACTION_TIMEOUT_MS = 5_000;
const REACTION_DENIED_TTL_MS = 15 * 60 * 1000;
const PERMISSION_WARNING_TTL_MS = 30 * 60 * 1000;
const WARN_THROTTLE_MS = 10 * 60 * 1000;
const STATE_TTL_MS = 60 * 60 * 1000;
const MAX_TRACKED_STATES = 2_000;

@Injectable()
export class FeishuReactionsService {
  private readonly logger = new Logger(FeishuReactionsService.name);
  private readonly states = new Map<string, ReactionQueueState>();
  private readonly deniedUntilByApp = new Map<string, number>();
  private readonly permissionWarnings = new Map<string, Map<string, ImBridgePermissionWarning>>();
  private readonly lastWarnAt = new Map<string, number>();

  private warnThrottled(key: string, message: string): void {
    const now = Date.now();
    if (now - (this.lastWarnAt.get(key) ?? 0) >= WARN_THROTTLE_MS) {
      this.lastWarnAt.set(key, now);
      this.logger.warn(message);
    }
  }

  private pruneStates(now = Date.now()): void {
    const cutoff = now - STATE_TTL_MS;
    for (const [key, entry] of this.states) {
      if (entry.inFlight === 0 && entry.updatedAt < cutoff) {
        this.states.delete(key);
      }
    }
    if (this.states.size >= MAX_TRACKED_STATES) {
      for (const [key, entry] of this.states) {
        if (this.states.size < MAX_TRACKED_STATES) break;
        if (entry.inFlight === 0) this.states.delete(key);
      }
    }
  }

  recordPermissionWarning(
    installationId: string,
    warning: Omit<ImBridgePermissionWarning, 'at'>,
  ): void {
    let bucket = this.permissionWarnings.get(installationId);
    if (!bucket) {
      bucket = new Map();
      this.permissionWarnings.set(installationId, bucket);
    }
    bucket.set(warning.scope, { ...warning, at: new Date().toISOString() });
  }

  getPermissionWarnings(installationId: string): ImBridgePermissionWarning[] {
    const bucket = this.permissionWarnings.get(installationId);
    if (!bucket) return [];
    const now = Date.now();
    const active: ImBridgePermissionWarning[] = [];
    for (const [scope, entry] of bucket.entries()) {
      if (now - Date.parse(entry.at) > PERMISSION_WARNING_TTL_MS) {
        bucket.delete(scope);
      } else {
        active.push(entry);
      }
    }
    return active;
  }

  enqueueTransition(
    payload: TurnReactionChangedPayload,
    resolveTarget: () => Promise<ResolvedBridgeReactionTarget | null>,
  ): Promise<boolean> {
    if (!payload.messageId || !payload.botId) return Promise.resolve(false);
    this.pruneStates();
    const queueKey = `${payload.messageId}:${payload.botId}`;
    const state = this.states.get(queueKey) ?? {
      chain: Promise.resolve(),
      generation: 0,
      inFlight: 0,
      workingReactionId: null,
      workingEmoji: null,
      settledReactionId: null,
      settledEmoji: null,
      settledStatus: null,
      updatedAt: Date.now(),
    };
    const gen = ++state.generation;
    state.inFlight += 1;
    state.updatedAt = Date.now();
    this.states.delete(queueKey);
    this.states.set(queueKey, state);

    const run = state.chain.then(() =>
      this.processTransition(payload, resolveTarget, state, gen)
        .catch((err) => {
          this.logger.warn(
            `Failed to handle ${payload.phase} reaction for message=${payload.messageId}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return false;
        })
        .finally(() => {
          state.inFlight = Math.max(0, state.inFlight - 1);
          state.updatedAt = Date.now();
          if (
            state.inFlight === 0 &&
            !state.workingReactionId &&
            !state.workingEmoji &&
            !state.settledReactionId &&
            !state.settledEmoji &&
            !state.settledStatus &&
            this.states.get(queueKey) === state
          ) {
            this.states.delete(queueKey);
          }
        }),
    );
    state.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async processTransition(
    payload: TurnReactionChangedPayload,
    resolveTarget: () => Promise<ResolvedBridgeReactionTarget | null>,
    state: ReactionQueueState,
    gen: number,
  ): Promise<boolean> {
    if (payload.phase === 'working' && state.generation !== gen) return false;
    const target = await resolveTarget();
    if (!target) return false;

    const { adapter, installation, externalMessageId, externalChatId } = target;
    if (target.reactionsEnabled === false) return false;
    const config = adapter.resolveReactionConfig
      ? adapter.resolveReactionConfig(installation)
      : FeishuProtocol.resolveReactionConfig(FeishuProtocol.parseConfig(installation.configJson));
    if (!config.enabled) return false;

    if (externalChatId && adapter.supportsWorkingPlaceholder?.(externalChatId, externalMessageId)) {
      if (payload.phase === 'working') {
        return adapter.setWorkingPlaceholder
          ? adapter.setWorkingPlaceholder(installation, {
              chatId: externalChatId,
              externalMessageId,
              triggerMessageId: payload.messageId,
              botId: payload.botId,
            })
          : false;
      }
      return adapter.clearWorkingPlaceholder
        ? adapter.clearWorkingPlaceholder(installation, {
            chatId: externalChatId,
            externalMessageId,
            triggerMessageId: payload.messageId,
            botId: payload.botId,
            status: payload.status ?? 'completed',
          })
        : false;
    }

    if (!adapter.addReaction || !adapter.removeReaction) return false;

    if (payload.phase === 'working') {
      return this.applyWorking(adapter, installation, externalMessageId, config.workingEmoji, state, gen);
    }

    const status = payload.status ?? 'completed';
    const targetEmoji = status === 'completed' ? config.doneEmoji : config.failedEmoji;
    return this.applySettled(adapter, installation, externalMessageId, targetEmoji, status, state, gen);
  }

  private async applyWorking(
    adapter: ImBridgeAdapter,
    installation: ImBridgeInstallationContext,
    externalMessageId: string,
    workingEmoji: string,
    state: ReactionQueueState,
    gen: number,
  ): Promise<boolean> {
    if (state.generation !== gen) return false;
    let acted = false;
    if (state.settledReactionId) {
      if (workingEmoji && state.settledEmoji === workingEmoji) {
        state.workingReactionId = state.settledReactionId;
        state.workingEmoji = workingEmoji;
        state.settledReactionId = null;
        state.settledEmoji = null;
        state.settledStatus = null;
        return false;
      }
      const removed = await adapter
        .removeReaction!(installation, { messageId: externalMessageId, reactionId: state.settledReactionId })
        .catch(() => false);
      if (removed) acted = true;
      state.settledReactionId = null;
    }
    state.settledEmoji = null;
    state.settledStatus = null;

    if (state.generation !== gen || !workingEmoji || state.workingEmoji === workingEmoji) return acted;
    if (state.workingReactionId) {
      await adapter
        .removeReaction!(installation, { messageId: externalMessageId, reactionId: state.workingReactionId })
        .catch(() => false);
      state.workingReactionId = null;
      state.workingEmoji = null;
      if (state.generation !== gen) return acted;
    }

    const added = await adapter
      .addReaction!(installation, { messageId: externalMessageId, emojiType: workingEmoji })
      .catch(() => ({ reactionId: null }));
    if (added.reactionId) {
      state.workingReactionId = added.reactionId;
      state.workingEmoji = workingEmoji;
      acted = true;
    }
    return acted;
  }

  private async applySettled(
    adapter: ImBridgeAdapter,
    installation: ImBridgeInstallationContext,
    externalMessageId: string,
    targetEmoji: string,
    status: string,
    state: ReactionQueueState,
    gen: number,
  ): Promise<boolean> {
    if (state.workingEmoji && targetEmoji && state.workingEmoji === targetEmoji) {
      state.settledReactionId = state.workingReactionId;
      state.settledEmoji = targetEmoji;
      state.settledStatus = status;
      state.workingReactionId = null;
      state.workingEmoji = null;
      return false;
    }

    let acted = false;
    if (state.workingReactionId) {
      const removed = await adapter
        .removeReaction!(installation, { messageId: externalMessageId, reactionId: state.workingReactionId })
        .catch(() => false);
      if (removed) acted = true;
      state.workingReactionId = null;
      state.workingEmoji = null;
    } else if (state.workingEmoji) {
      state.workingEmoji = null;
    }

    if (state.generation !== gen) return acted;
    if (
      (state.settledStatus === status && state.settledEmoji === targetEmoji) ||
      (targetEmoji && state.settledEmoji === targetEmoji)
    ) {
      state.settledStatus = status;
      return acted;
    }

    if (state.settledReactionId && state.settledEmoji !== targetEmoji) {
      const removed = await adapter
        .removeReaction!(installation, { messageId: externalMessageId, reactionId: state.settledReactionId })
        .catch(() => false);
      if (removed) acted = true;
      state.settledReactionId = null;
      state.settledEmoji = null;
      if (state.generation !== gen) return acted;
    }

    if (!targetEmoji) {
      state.settledStatus = status;
      state.settledEmoji = '';
      state.settledReactionId = null;
      return acted;
    }

    const added = await adapter
      .addReaction!(installation, { messageId: externalMessageId, emojiType: targetEmoji })
      .catch(() => ({ reactionId: null }));
    if (added.reactionId) {
      state.settledReactionId = added.reactionId;
      state.settledEmoji = targetEmoji;
      state.settledStatus = status;
      acted = true;
    }
    return acted;
  }

  async addReaction(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    messageId: string,
    emojiType: string,
  ): Promise<{ reactionId: string | null; permissionDenied?: boolean }> {
    const appKey = `${creds.domain || 'feishu'}:${creds.appId}`;
    if ((this.deniedUntilByApp.get(appKey) ?? 0) > Date.now()) {
      return { reactionId: null, permissionDenied: true };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REACTION_TIMEOUT_MS);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = `${FeishuProtocol.apiBase(creds.domain)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`;
      const res = await client.getFetch()(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
        signal: controller.signal,
      });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
      if (FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
        this.deniedUntilByApp.set(appKey, Date.now() + REACTION_DENIED_TTL_MS);
        const detail = `Missing Feishu scope im:message.reactions:write_only (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'})`;
        this.recordPermissionWarning(installationId, {
          scope: 'im:message.reactions:write_only',
          code: parsed.code,
          status: parsed.status,
          message: detail,
        });
        this.warnThrottled(`reaction-perm:${appKey}`, detail);
        return { reactionId: null, permissionDenied: true };
      }
      if (!parsed.ok) {
        this.warnThrottled(
          `reaction-add:${appKey}`,
          `Feishu addReaction(${emojiType}) degraded (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'failed'}`,
        );
        return { reactionId: null };
      }
      const reactionId =
        typeof parsed.data?.reaction_id === 'string' && parsed.data.reaction_id.trim()
          ? parsed.data.reaction_id.trim()
          : null;
      return { reactionId };
    } catch (err) {
      this.warnThrottled(
        `reaction-add:${appKey}`,
        `Feishu addReaction(${emojiType}) error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { reactionId: null };
    } finally {
      clearTimeout(timer);
    }
  }

  async removeReaction(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    messageId: string,
    reactionId: string,
  ): Promise<boolean> {
    const appKey = `${creds.domain || 'feishu'}:${creds.appId}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REACTION_TIMEOUT_MS);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = `${FeishuProtocol.apiBase(creds.domain)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`;
      const res = await client.getFetch()(url, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
      if (FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
        this.deniedUntilByApp.set(appKey, Date.now() + REACTION_DENIED_TTL_MS);
        this.recordPermissionWarning(installationId, {
          scope: 'im:message.reactions:write_only',
          code: parsed.code,
          status: parsed.status,
          message: `Missing Feishu scope im:message.reactions:write_only (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'})`,
        });
        return false;
      }
      return parsed.ok;
    } catch (err) {
      this.warnThrottled(
        `reaction-del:${appKey}`,
        `Feishu removeReaction error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

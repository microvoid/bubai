import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { MessageAttachment } from '@bubai/db';
import { normalizeProgressSnapshot } from '@bubx/bot-adapters/progress';
import { REMOTE_DELEGATE_CAPABILITY } from '@bubx/bot-adapters/runtimes/cli/schema';
import { WebSocket } from 'ws';
import type {
  BotDelegationRecord,
  BotDelegationStatus,
  DelegationArtifactMeta,
  DelegationCapableSocketState,
  DispatchDelegationParams,
  ResolveAgentSocket,
  TrackedDelegation,
} from './bot-gateway-delegation.interface.js';
export type { BotDelegationRecord, BotDelegationStatus, DelegationArtifactMeta, DelegationCapableSocketState, DispatchDelegationParams, ResolveAgentSocket };

@Injectable()
export class BotGatewayDelegationTracker {
  static readonly MAX_CONCURRENT_ACTIVE = 64;
  static readonly MAX_ARTIFACTS_PER_DELEGATION = 16;
  static readonly MIN_TIMEOUT_MS = 10_000;
  static readonly MAX_TIMEOUT_MS = 60 * 60 * 1000;
  static readonly SETTLED_TTL_MS = 10 * 60 * 1000;

  private readonly delegations = new Map<string, TrackedDelegation>();

  private activeCount(): number {
    let count = 0;
    for (const entry of this.delegations.values()) if (entry.status === 'running') count += 1;
    return count;
  }

  private toPublicRecord(e: TrackedDelegation): BotDelegationRecord {
    return {
      delegationId: e.delegationId,
      status: e.status,
      parentBotId: e.parentBotId,
      targetAgentId: e.targetAgentId,
      targetName: e.targetName,
      startedAt: e.startedAt,
      ...(e.targetExternalId !== undefined ? { targetExternalId: e.targetExternalId } : {}),
      ...(e.targetCliId !== undefined ? { targetCliId: e.targetCliId } : {}),
      ...(e.channelId !== null ? { channelId: e.channelId } : {}),
      ...(e.threadId !== null ? { threadId: e.threadId } : {}),
      ...(e.title ? { title: e.title } : {}),
      ...(e.sessionKey ? { sessionKey: e.sessionKey } : {}),
      ...(e.sessionId ? { sessionId: e.sessionId } : {}),
      ...(e.content !== undefined ? { content: e.content } : {}),
      ...(e.error !== undefined ? { error: e.error } : {}),
      ...(e.attachments.length > 0 ? { attachments: [...e.attachments] } : {}),
      ...(e.progress ? { progress: e.progress } : {}),
      ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
      ...(e.finishedAt !== undefined ? { finishedAt: e.finishedAt } : {}),
    };
  }

  private requireCallerEntry(delegationId: string, callerBotId: string, action: string): TrackedDelegation {
    const entry = this.delegations.get(delegationId);
    if (!entry) throw new NotFoundException('Delegation not found');
    if (entry.parentBotId !== callerBotId) throw new ForbiddenException(`Not authorized to ${action} this delegation`);
    return entry;
  }

  private sendToSocket(
    state: DelegationCapableSocketState | undefined,
    frame: Record<string, unknown>,
  ): boolean {
    if (!state || !state.online || state.ws.readyState !== WebSocket.OPEN) return false;
    try {
      state.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private scheduleGc(entry: TrackedDelegation): void {
    if (entry.gcTimer) clearTimeout(entry.gcTimer);
    entry.gcTimer = setTimeout(() => {
      if (this.delegations.get(entry.delegationId) === entry) {
        this.delegations.delete(entry.delegationId);
      }
    }, BotGatewayDelegationTracker.SETTLED_TTL_MS);
    entry.gcTimer.unref?.();
  }

  private settleEntry(
    entry: TrackedDelegation,
    terminal: {
      status: Exclude<BotDelegationStatus, 'running'>;
      content?: string;
      sessionId?: string;
      attachments?: MessageAttachment[];
      error?: string;
      durationMs?: number;
    },
    resolveSocket?: ResolveAgentSocket,
  ): void {
    if (entry.status !== 'running') return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    const now = Date.now();
    entry.status = terminal.status;
    entry.finishedAt = now;
    entry.durationMs =
      typeof terminal.durationMs === 'number' && Number.isFinite(terminal.durationMs)
        ? Math.max(0, Math.floor(terminal.durationMs))
        : Math.max(0, now - entry.startedAt);
    if (terminal.content !== undefined) entry.content = terminal.content;
    if (terminal.sessionId) entry.sessionId = terminal.sessionId;
    if (terminal.error !== undefined) entry.error = terminal.error;
    if (terminal.attachments) entry.attachments = terminal.attachments;
    this.scheduleGc(entry);

    if (resolveSocket) {
      this.sendToSocket(resolveSocket(entry.parentBotId), {
        type: 'bot.delegate.complete',
        payload: {
          delegationId: entry.delegationId,
          agentId: entry.targetAgentId,
          status: entry.status,
          ...(entry.content !== undefined ? { content: entry.content } : {}),
          ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
          ...(entry.attachments.length > 0 ? { attachments: [...entry.attachments] } : {}),
          ...(entry.error !== undefined ? { error: entry.error } : {}),
          durationMs: entry.durationMs,
        },
      });
    }
  }

  dispatchDelegation(
    targetState: DelegationCapableSocketState | undefined,
    params: DispatchDelegationParams,
    resolveSocket: ResolveAgentSocket,
  ): BotDelegationRecord {
    if (!targetState || !targetState.online || targetState.ws.readyState !== WebSocket.OPEN) {
      throw new ConflictException({
        code: 'BOT_OFFLINE',
        message: `Target agent "${params.targetName}" is offline (not connected to /ws/bot)`,
      });
    }
    if (!targetState.capabilities.includes(REMOTE_DELEGATE_CAPABILITY)) {
      throw new BadRequestException({
        code: 'CLI_UPGRADE_REQUIRED',
        message: `Connected remote agent "${params.targetName}" does not support cross-device delegation; please upgrade bub CLI on that machine`,
      });
    }
    if (this.activeCount() >= BotGatewayDelegationTracker.MAX_CONCURRENT_ACTIVE) {
      throw new ConflictException({
        code: 'DELEGATE_CONCURRENCY_LIMIT',
        message: 'Too many active cross-device delegations in progress; please retry shortly',
      });
    }

    const delegationId = `del_${randomUUID()}`;
    const startedAt = Date.now();
    const rawTimeout = params.timeoutMs;
    const timeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(
            Math.max(Math.floor(rawTimeout), BotGatewayDelegationTracker.MIN_TIMEOUT_MS),
            BotGatewayDelegationTracker.MAX_TIMEOUT_MS,
          )
        : BotGatewayDelegationTracker.MAX_TIMEOUT_MS;

    const entry: TrackedDelegation = {
      delegationId,
      status: 'running',
      organizationId: params.organizationId,
      parentBotId: params.parentBotId,
      parentBotName: params.parentBotName,
      parentTurnId: params.parentTurnId,
      targetAgentId: params.targetAgentId,
      targetExternalId: params.targetExternalId,
      targetName: params.targetName,
      targetCliId: params.targetCliId,
      targetConnectionId: targetState.connectionId,
      channelId: params.channelId ?? null,
      threadId: params.threadId ?? null,
      privateChannelId: params.privateChannelId ?? null,
      title: params.title,
      sessionKey: params.sessionKey,
      depth: params.depth,
      visibility: params.visibility,
      attachments: [],
      artifactsById: new Map(),
      startedAt,
    };

    entry.timer = setTimeout(() => {
      if (entry.status !== 'running') return;
      const reason = `Cross-device delegation timed out after ${Math.round(timeoutMs / 1000)}s`;
      this.sendToSocket(resolveSocket(entry.targetAgentId), {
        type: 'bot.delegate.cancel',
        payload: { delegationId, agentId: entry.targetAgentId, reason },
      });
      this.settleEntry(entry, { status: 'timeout', error: reason }, resolveSocket);
    }, timeoutMs);
    entry.timer.unref?.();

    const sent = this.sendToSocket(targetState, {
      type: 'bot.delegate.request',
      payload: {
        delegationId,
        parentBotId: params.parentBotId,
        parentBotName: params.parentBotName,
        ...(params.parentTurnId ? { parentTurnId: params.parentTurnId } : {}),
        targetAgentId: params.targetAgentId,
        ...(params.targetExternalId ? { targetExternalId: params.targetExternalId } : {}),
        ...(params.channelId ? { channelId: params.channelId } : {}),
        ...(params.threadId ? { threadId: params.threadId } : {}),
        prompt: params.prompt,
        ...(params.title ? { title: params.title } : {}),
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        depth: params.depth,
        visibility: params.visibility,
        ...(params.model ? { model: params.model } : {}),
        ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
        timeoutMs,
      },
    });
    if (!sent) {
      clearTimeout(entry.timer);
      throw new ConflictException({
        code: 'BOT_OFFLINE',
        message: `Failed to dispatch delegation to offline target "${params.targetName}"`,
      });
    }

    this.delegations.set(delegationId, entry);
    return this.toPublicRecord(entry);
  }

  getDelegationForCaller(delegationId: string, callerBotId: string): BotDelegationRecord {
    return this.toPublicRecord(this.requireCallerEntry(delegationId, callerBotId, 'access'));
  }

  cancelDelegationForCaller(
    delegationId: string,
    callerBotId: string,
    reason: string | undefined,
    resolveSocket: ResolveAgentSocket,
  ): { delegationId: string; status: BotDelegationStatus } {
    const entry = this.requireCallerEntry(delegationId, callerBotId, 'cancel');
    if (entry.status !== 'running') return { delegationId: entry.delegationId, status: entry.status };
    const text = reason || 'Cancelled by caller';
    this.sendToSocket(resolveSocket(entry.targetAgentId), {
      type: 'bot.delegate.cancel',
      payload: { delegationId: entry.delegationId, agentId: entry.targetAgentId, reason: text },
    });
    this.settleEntry(entry, { status: 'cancelled', error: text }, resolveSocket);
    return { delegationId: entry.delegationId, status: entry.status };
  }

  getActiveTargetUploadContext(delegationId: string, targetBotId: string) {
    const entry = this.delegations.get(delegationId);
    if (!entry) throw new NotFoundException('Delegation not found');
    if (entry.targetAgentId !== targetBotId) throw new ForbiddenException('Not authorized to upload artifacts for this delegation');
    if (entry.status !== 'running') throw new ConflictException('Delegation is no longer running');
    if (entry.artifactsById.size >= BotGatewayDelegationTracker.MAX_ARTIFACTS_PER_DELEGATION) {
      throw new BadRequestException(`Delegation artifact limit exceeded (max ${BotGatewayDelegationTracker.MAX_ARTIFACTS_PER_DELEGATION})`);
    }
    return { organizationId: entry.organizationId, channelId: entry.channelId, privateChannelId: entry.privateChannelId };
  }

  registerArtifact(delegationId: string, targetBotId: string, meta: DelegationArtifactMeta): void {
    const entry = this.delegations.get(delegationId);
    if (!entry || entry.targetAgentId !== targetBotId || entry.status !== 'running') return;
    entry.artifactsById.set(meta.attachment.id, meta);
  }

  getArtifactForCaller(delegationId: string, callerBotId: string, attachmentId: string): DelegationArtifactMeta {
    const entry = this.requireCallerEntry(delegationId, callerBotId, 'download artifacts for');
    const meta = entry.artifactsById.get(attachmentId);
    if (!meta) throw new NotFoundException('Delegation artifact not found');
    return meta;
  }

  handleIncomingFrame(
    connectionId: string,
    type: string,
    payload: Record<string, unknown>,
    resolveSocket: ResolveAgentSocket,
  ): void {
    const delegationId =
      typeof payload.delegationId === 'string' ? payload.delegationId.trim() : '';
    const entry = delegationId ? this.delegations.get(delegationId) : undefined;
    if (!entry || entry.status !== 'running') return;
    const agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : '';

    if (type === 'bot.delegate.progress') {
      if (entry.targetConnectionId !== connectionId || agentId !== entry.targetAgentId) return;
      const normalized = payload.snapshot ? normalizeProgressSnapshot(payload.snapshot) : undefined;
      const stamped = normalized
        ? { ...normalized, updatedAt: Math.max(Date.now(), entry.progress?.updatedAt ?? 0) }
        : undefined;
      if (stamped) entry.progress = stamped;
      const milestoneLabel =
        typeof payload.milestoneLabel === 'string' && payload.milestoneLabel.trim()
          ? payload.milestoneLabel.trim().slice(0, 120)
          : undefined;
      this.sendToSocket(resolveSocket(entry.parentBotId), {
        type: 'bot.delegate.progress',
        payload: {
          delegationId: entry.delegationId,
          agentId: entry.targetAgentId,
          ...(stamped ? { snapshot: stamped } : {}),
          ...(milestoneLabel ? { milestoneLabel } : {}),
        },
      });
      return;
    }

    if (type === 'bot.delegate.complete') {
      if (entry.targetConnectionId !== connectionId || agentId !== entry.targetAgentId) return;
      const rawStatus = payload.status;
      const status: Exclude<BotDelegationStatus, 'running'> =
        rawStatus === 'completed' ||
        rawStatus === 'failed' ||
        rawStatus === 'cancelled' ||
        rawStatus === 'timeout'
          ? rawStatus
          : 'completed';
      const verifiedAttachments: MessageAttachment[] = [];
      if (Array.isArray(payload.attachments)) {
        for (const item of payload.attachments) {
          const id =
            item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
              ? (item as { id: string }).id.trim()
              : '';
          const registered = id ? entry.artifactsById.get(id) : undefined;
          if (registered) verifiedAttachments.push(registered.attachment);
        }
      }
      this.settleEntry(
        entry,
        {
          status,
          content: typeof payload.content === 'string' ? payload.content : undefined,
          sessionId:
            typeof payload.sessionId === 'string' && payload.sessionId.trim()
              ? payload.sessionId.trim()
              : undefined,
          error:
            typeof payload.error === 'string' && payload.error.trim()
              ? payload.error.trim()
              : undefined,
          durationMs:
            typeof payload.durationMs === 'number' && Number.isFinite(payload.durationMs)
              ? payload.durationMs
              : undefined,
          attachments: verifiedAttachments,
        },
        resolveSocket,
      );
      return;
    }

    if (type === 'bot.delegate.cancel') {
      const callerSock = resolveSocket(entry.parentBotId);
      if (!callerSock || callerSock.connectionId !== connectionId) return;
      if (agentId && agentId !== entry.parentBotId) return;
      const reason =
        typeof payload.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim()
          : 'Cancelled by caller';
      this.sendToSocket(resolveSocket(entry.targetAgentId), {
        type: 'bot.delegate.cancel',
        payload: { delegationId: entry.delegationId, agentId: entry.targetAgentId, reason },
      });
      this.settleEntry(entry, { status: 'cancelled', error: reason }, resolveSocket);
    }
  }

  rejectConnection(connectionId: string, resolveSocket: ResolveAgentSocket): void {
    for (const entry of this.delegations.values()) {
      if (entry.status === 'running' && entry.targetConnectionId === connectionId) {
        this.settleEntry(
          entry,
          {
            status: 'failed',
            error: `Target agent "${entry.targetName}" disconnected during cross-device delegation`,
          },
          resolveSocket,
        );
      }
    }
  }
}

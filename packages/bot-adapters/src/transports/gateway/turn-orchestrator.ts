import type {
  BotTurnRequestedEvent,
  BubaiClient,
} from '@bubai/chat-client';
import type { AgentProgressSnapshot } from '../../core/progress/index.js';
import {
  downloadEventAttachmentsToStore,
  withTurnFiles,
} from './attachments.js';
import type { LocalRuntimeProvider } from './provider.js';
import {
  buildReadOnlySidecarBindingKey,
  classifyReadOnlySidecarIntent,
  resolveMaxReadOnlySidecarsPerBinding,
  stripReadOnlySidecarPrefix,
} from './read-only-sidecar.js';
import {
  ThreadTurnCoordinator,
  type AdmitTurnDecision,
  type CoalescedInboxJournalTurn,
  type FollowUpBatch,
} from './thread-coordinator.js';
import type {
  CoalescedInboxEntry,
  PendingTurn,
  TurnJournal,
} from './turn-journal.js';
import type { TurnSendLedger } from './turn-send-ledger.js';

const NO_REPLY_SENTINEL = '[[NO_REPLY]]';
const DEFAULT_COMPLETE_TURN_TIMEOUT_MS = 30_000;

export interface ActiveTurnCancelHandle {
  bindingKey: string;
  agentId: string;
  cancelController: AbortController;
  markCancelled(reason?: string): void;
}

export interface TurnOrchestratorTrackOptions {
  coalescedItems?: CoalescedInboxEntry[];
  preloadedInputPaths?: string[];
  inboxJournalIdToClear?: string;
  alreadyAdmitted?: boolean;
  readOnlySidecar?: {
    parentBindingKey: string;
    hostTurnId: string;
  };
}

export interface AdmittedReadOnlySidecar {
  turn: PendingTurn;
  event: BotTurnRequestedEvent;
  parentBindingKey: string;
  hostTurnId: string;
  activeSidecarCount: number;
}

export interface TurnOrchestratorDeps {
  signal: AbortSignal;
  stateDir?: string;
  journal: TurnJournal;
  sendLedger: TurnSendLedger;
  provider: LocalRuntimeProvider;
  defaultLimiter?: import('../../core/process/index.js').TurnLimiter;
  idleTimeoutMs: number;
  isDraining: () => boolean;
  onActivity: (ts?: number) => void;
  onWorkStateChanged: () => void;
  clearCrossDaemonTurnActivity: (stateDir: string | undefined, messageId: string) => void;
  requestSignal: (timeoutMs: number) => AbortSignal;
  isRetryable: (status?: number) => boolean;
  computeRetryBackoffMs: (baseMs: number) => number;
  wait: (ms: number) => Promise<void>;
  formatErrorWithCause: (err: unknown) => string;
  reportExplicitProgress: (turnMessageId: string, text: string, slotId?: string) => Promise<boolean>;
  trackTurn: (
    messageId: string,
    sdk: BubaiClient,
    load: () => { turn: PendingTurn; event?: BotTurnRequestedEvent } | undefined,
    sendProgressOverWs?: (botId: string, turnMessageId: string, snapshot: AgentProgressSnapshot) => boolean,
    getGatewayToken?: () => string | undefined,
    turnOpts?: TurnOrchestratorTrackOptions,
  ) => void;
}

/**
 * Pure helper synthesizing a merged follow-up `BotTurnRequestedEvent` from all
 * absorbed inbox items in arrival order, preserving all attachment attributions.
 */
export function buildCoalescedSyntheticEvent(
  followUp: FollowUpBatch,
  newTurnId: string,
  refreshedHistory?: BotTurnRequestedEvent['history'],
): BotTurnRequestedEvent {
  const items = followUp.items;
  const latest = items[items.length - 1]!;
  const mergedAttachments: BotTurnRequestedEvent['triggerMessage']['attachments'] = [];
  const seenAttKeys = new Set<string>();
  for (const item of items) {
    for (const att of item.triggerMessage.attachments ?? []) {
      const key = `${item.triggerMessage.id}:${att.id || att.url || att.name}`;
      if (seenAttKeys.has(key)) continue;
      seenAttKeys.add(key);
      mergedAttachments.push({
        ...att,
        sourceMessageId: att.sourceMessageId || item.triggerMessage.id,
      });
    }
  }
  const combinedContent =
    items.length === 1
      ? latest.triggerMessage.content
      : items
          .map((item) => {
            const sender = item.triggerMessage.senderName || 'user';
            return `[${sender}] ${item.triggerMessage.content}`;
          })
          .join('\n\n');
  const base = followUp.baseEvent;
  const progressEndpoint = base.outboundApi.progressEndpoint.includes(base.replyTarget.messageId)
    ? base.outboundApi.progressEndpoint.replace(base.replyTarget.messageId, newTurnId)
    : `${base.outboundApi.endpoint.replace(/\/+$/, '')}/${newTurnId}/progress`;
  return {
    ...base,
    eventId: `coalesced:${newTurnId}`,
    turnId: newTurnId,
    history: refreshedHistory ?? base.history,
    triggerMessage: {
      ...latest.triggerMessage,
      content: combinedContent,
      attachments: mergedAttachments.slice(0, 16),
    },
    replyTarget: {
      ...base.replyTarget,
      messageId: newTurnId,
    },
    outboundApi: {
      ...base.outboundApi,
      placeholderMessageId: newTurnId,
      progressEndpoint,
    },
  };
}

/**
 * PiBot-aligned session turn orchestrator extracted from `gateway.ts`:
 * - Owns per-`bindingKey` admission (`idle -> run_now`, `busy -> liveSteer | followUpInbox`)
 * - Owns durable `TurnJournal` persistence & reconnect/restart recovery
 * - Owns atomic steer reconciliation and single follow-up execution
 * - Owns graceful `cancelTurn()` parity with PiBot's `agent.abort()`
 */
export class GatewayTurnOrchestrator {
  readonly coordinator = new ThreadTurnCoordinator();
  private readonly busyAdmissionChainByBinding = new Map<string, Promise<void>>();
  private readonly inFlightSteerByBinding = new Map<string, Promise<void>>();
  private readonly activeCancelHandles = new Map<string, ActiveTurnCancelHandle>();
  private activeAbsorptions = 0;

  constructor(private readonly deps: TurnOrchestratorDeps) {}

  get pendingAbsorptionCount(): number {
    return this.activeAbsorptions;
  }

  registerCancelHandle(turnMessageId: string, handle: ActiveTurnCancelHandle): void {
    this.activeCancelHandles.set(turnMessageId, handle);
  }

  unregisterCancelHandle(turnMessageId: string): void {
    this.activeCancelHandles.delete(turnMessageId);
  }

  /**
   * Gracefully cancel an active turn (PiBot `agent.abort()` parity).
   * Prefers native warm-session cancellation (`provider.cancelTurn`) so persistent
   * processes (`agy acp`, `codex-app`, `pi --mode rpc`, `claude-stream`, PiBot `Agent`)
   * stay warm for any queued follow-up turn; falls back to aborting the turn signal.
   */
  async cancelTurn(turnMessageId: string, reason = 'Turn cancelled by user'): Promise<boolean> {
    const handle = this.activeCancelHandles.get(turnMessageId);
    if (!handle) return false;

    this.coordinator.closeSteeringWindow(handle.bindingKey, turnMessageId);
    handle.markCancelled(reason);

    let handledNatively = false;
    if (typeof this.deps.provider.cancelTurn === 'function') {
      try {
        handledNatively = Boolean(await this.deps.provider.cancelTurn(handle.bindingKey, reason));
      } catch {
        handledNatively = false;
      }
    }

    if (!handledNatively && !handle.cancelController.signal.aborted) {
      handle.cancelController.abort(new DOMException(reason, 'AbortError'));
    }
    return true;
  }

  async waitForInFlightSteer(bindingKey: string): Promise<void> {
    const pendingSteer = this.inFlightSteerByBinding.get(bindingKey);
    if (pendingSteer && !this.deps.signal.aborted) {
      await pendingSteer.catch(() => {});
    }
  }

  async waitForPendingAdmissions(bindingKey: string): Promise<void> {
    // Wait for any in-flight attachment download / inbox admission on this bindingKey
    // (up to 3 chained passes) so bursts arriving together merge cleanly into 1 follow-up.
    for (let pass = 0; pass < 3 && !this.deps.signal.aborted; pass += 1) {
      const pendingAdmissions = this.busyAdmissionChainByBinding.get(bindingKey);
      if (!pendingAdmissions) break;
      await pendingAdmissions.catch(() => {});
      if (this.busyAdmissionChainByBinding.get(bindingKey) === pendingAdmissions) break;
    }
  }

  recoverPersistedInbox(
    turn: CoalescedInboxJournalTurn,
    sdk: BubaiClient,
    sendProgressOverWs?: (botId: string, turnMessageId: string, snapshot: AgentProgressSnapshot) => boolean,
    getGatewayToken?: () => string | undefined,
  ): void {
    const recovery = this.coordinator.reserveForRecovery(turn);
    if (recovery.reserved) {
      void this.launchCoalescedFollowUp(
        {
          bindingKey: turn.bindingKey,
          agentId: turn.agentId,
          parentTurnId: turn.ownerTurnId ?? turn.messageId,
          baseEvent: turn.baseEvent,
          items: turn.items,
          inboxJournalId: turn.messageId,
          inboxJournalEntry: turn,
        },
        sdk,
        sendProgressOverWs,
        getGatewayToken,
      );
    } else if (recovery.mergedInboxJournalEntry) {
      this.deps.journal.save(recovery.mergedInboxJournalEntry);
    }
  }

  async absorbRedundantTurn(
    sdk: BubaiClient,
    absorbedTurnId: string,
    hostTurnId: string,
    absorbMode: 'steer' | 'coalesce',
  ): Promise<void> {
    let retryMs = 300;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (this.deps.signal.aborted) return;
      try {
        await sdk.completeBotTurn(
          absorbedTurnId,
          {
            status: 'completed',
            content: NO_REPLY_SENTINEL,
            adapterMeta: { absorbedByTurnId: hostTurnId, absorbMode },
          },
          { signal: this.deps.requestSignal(DEFAULT_COMPLETE_TURN_TIMEOUT_MS) },
        );
        return;
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 404 || status === 409) return;
        if (!this.deps.isRetryable(status) || attempt + 1 >= 5) return;
        await this.deps.wait(this.deps.computeRetryBackoffMs(retryMs));
        retryMs = Math.min(retryMs * 2, 5_000);
      }
    }
  }

  async launchCoalescedFollowUp(
    followUp: FollowUpBatch,
    sdk: BubaiClient,
    sendProgressOverWs?: (botId: string, turnMessageId: string, snapshot: AgentProgressSnapshot) => boolean,
    getGatewayToken?: () => string | undefined,
  ): Promise<void> {
    const { signal, journal, provider } = this.deps;
    if (signal.aborted || this.deps.isDraining()) {
      const released = this.coordinator.releaseTransitioning(followUp.bindingKey);
      const mergedEntry = this.coordinator.buildPersistedInboxEntry(
        followUp.bindingKey,
        followUp.agentId,
        released.baseEvent ?? followUp.baseEvent,
        followUp.items,
        released.extraItems,
        { ownerTurnId: followUp.parentTurnId, handedOff: this.deps.isDraining() },
      );
      journal.save(mergedEntry);
      return;
    }

    this.activeAbsorptions += 1;
    try {
      const threadId = followUp.baseEvent.replyTarget.threadId || followUp.baseEvent.threadId || null;
      const triggerMessageIds = followUp.items
        .map((item) => item.triggerMessage.id)
        .filter((id): id is string => Boolean(id));
      const absorbedTurnIds = followUp.items
        .map((item) => item.turnId)
        .filter((id): id is string => Boolean(id));
      const parentTurnId =
        followUp.parentTurnId && !followUp.parentTurnId.startsWith('coalesced-inbox:')
          ? followUp.parentTurnId
          : undefined;

      let created:
        | {
            turnId: string;
            history?: BotTurnRequestedEvent['history'];
            activeTriggerMessageIds?: string[];
          }
        | undefined;
      let skippedAllDeleted = false;
      let useStandaloneFallback = typeof sdk.createBotFollowupTurn !== 'function';
      if (!useStandaloneFallback) {
        let retryMs = 250;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          if (signal.aborted || this.deps.isDraining()) {
            const released = this.coordinator.releaseTransitioning(followUp.bindingKey);
            const mergedEntry = this.coordinator.buildPersistedInboxEntry(
              followUp.bindingKey,
              followUp.agentId,
              released.baseEvent ?? followUp.baseEvent,
              followUp.items,
              released.extraItems,
              { ownerTurnId: followUp.parentTurnId, handedOff: this.deps.isDraining() },
            );
            journal.save(mergedEntry);
            return;
          }
          try {
            const res = await sdk.createBotFollowupTurn(
              {
                botId: followUp.agentId,
                channelId: followUp.baseEvent.channel.id,
                threadId,
                ...(parentTurnId ? { parentTurnId } : {}),
                triggerMessageIds,
                absorbedTurnIds,
              },
              { signal: this.deps.requestSignal(DEFAULT_COMPLETE_TURN_TIMEOUT_MS) },
            );
            if (res?.skipped) {
              skippedAllDeleted = true;
            } else if (typeof res?.turnId === 'string' && res.turnId.trim()) {
              created = {
                turnId: res.turnId,
                history: res.history,
                ...(Array.isArray(res.activeTriggerMessageIds)
                  ? { activeTriggerMessageIds: res.activeTriggerMessageIds }
                  : {}),
              };
            } else {
              useStandaloneFallback = true;
            }
            break;
          } catch (err) {
            const status = (err as { status?: number }).status;
            if (status === 404 || status === 405 || status === 501) {
              useStandaloneFallback = true;
              break;
            }
            if (this.deps.isRetryable(status) && attempt + 1 < 5 && !signal.aborted && !this.deps.isDraining()) {
              await this.deps.wait(this.deps.computeRetryBackoffMs(retryMs));
              retryMs = Math.min(retryMs * 2, 4_000);
              continue;
            }
            const released = this.coordinator.releaseTransitioning(followUp.bindingKey);
            const isTerminalClientReject = status === 400 || status === 403;
            if (isTerminalClientReject) {
              if (released.extraItems.length > 0 && !this.deps.isDraining() && !signal.aborted) {
                const nextEntry = this.coordinator.buildPersistedInboxEntry(
                  followUp.bindingKey,
                  followUp.agentId,
                  released.baseEvent ?? followUp.baseEvent,
                  released.extraItems,
                );
                journal.save(nextEntry);
              } else {
                journal.remove(followUp.inboxJournalId);
              }
            } else {
              const mergedEntry = this.coordinator.buildPersistedInboxEntry(
                followUp.bindingKey,
                followUp.agentId,
                released.baseEvent ?? followUp.baseEvent,
                followUp.items,
                released.extraItems,
                { ownerTurnId: followUp.parentTurnId, handedOff: this.deps.isDraining() },
              );
              journal.save(mergedEntry);
            }
            if (!signal.aborted) {
              console.error(
                JSON.stringify({
                  ts: new Date().toISOString(),
                  event: isTerminalClientReject
                    ? 'bridge.coalesced_followup_dropped'
                    : 'bridge.coalesced_followup_failed',
                  agentId: followUp.agentId,
                  bindingKey: followUp.bindingKey,
                  ...(status !== undefined ? { status } : {}),
                  error: this.deps.formatErrorWithCause(err),
                }),
              );
            }
            return;
          }
        }
      }

      if (skippedAllDeleted) {
        const released = this.coordinator.releaseTransitioning(followUp.bindingKey);
        if (released.extraItems.length > 0 && !this.deps.isDraining() && !signal.aborted) {
          const nextEntry = this.coordinator.buildPersistedInboxEntry(
            followUp.bindingKey,
            followUp.agentId,
            released.baseEvent ?? followUp.baseEvent,
            released.extraItems,
          );
          journal.save(nextEntry);
          this.recoverPersistedInbox(nextEntry, sdk, sendProgressOverWs, getGatewayToken);
        } else {
          journal.remove(followUp.inboxJournalId);
        }
        return;
      }

      const activeIdSet = created?.activeTriggerMessageIds?.length
        ? new Set(created.activeTriggerMessageIds)
        : undefined;
      const effectiveItems = activeIdSet
        ? followUp.items.filter((item) => activeIdSet.has(item.triggerMessage.id))
        : followUp.items;
      const effectiveFollowUp: FollowUpBatch =
        effectiveItems.length > 0 && effectiveItems.length !== followUp.items.length
          ? { ...followUp, items: effectiveItems }
          : followUp;

      const preloadedInputPaths = [
        ...new Set(effectiveFollowUp.items.flatMap((item) => item.localInputPaths)),
      ];

      if (created) {
        const syntheticEvent = buildCoalescedSyntheticEvent(
          effectiveFollowUp,
          created.turnId,
          created.history,
        );
        const prepared = provider.prepareTurn(syntheticEvent);
        const nextTurn: PendingTurn = {
          ...prepared,
          messageId: created.turnId,
          bindingKey: effectiveFollowUp.bindingKey,
          ownerPid: process.pid,
        };
        this.deps.clearCrossDaemonTurnActivity(this.deps.stateDir, created.turnId);
        journal.save(nextTurn);
        this.coordinator.activateFollowUp(
          effectiveFollowUp.bindingKey,
          created.turnId,
          syntheticEvent,
          effectiveFollowUp.items,
        );
        this.deps.trackTurn(
          created.turnId,
          sdk,
          () => ({ turn: nextTurn, event: syntheticEvent }),
          sendProgressOverWs,
          getGatewayToken,
          {
            coalescedItems: effectiveFollowUp.items,
            preloadedInputPaths,
            inboxJournalIdToClear: effectiveFollowUp.inboxJournalId,
            alreadyAdmitted: true,
          },
        );
        return;
      }

      // Backward-compatible fallback for older servers without POST /api/bot/turns/followup.
      const fallbackTurnId = followUp.items[followUp.items.length - 1]!.turnId;
      const syntheticEvent = buildCoalescedSyntheticEvent(followUp, fallbackTurnId);
      const prepared = provider.prepareTurn(syntheticEvent);
      const fallbackTurn: PendingTurn = {
        ...prepared,
        messageId: fallbackTurnId,
        bindingKey: followUp.bindingKey,
        ownerPid: process.pid,
      };
      const limiter = provider.limiterFor?.(fallbackTurn, syntheticEvent) ?? this.deps.defaultLimiter;
      const runFallback = async () =>
        withTurnFiles(
          syntheticEvent,
          sdk,
          signal,
          async (files) => {
            return await provider.executeTurn({
              files,
              sdk,
              gatewayToken: getGatewayToken?.(),
              signal,
              initial: fallbackTurn,
              event: syntheticEvent,
              coalescedItems: followUp.items,
              idleTimeoutMs: this.deps.idleTimeoutMs,
              activity: () => {
                this.deps.onActivity();
              },
              progress: async () => {
                this.deps.onActivity();
              },
            });
          },
          { stateDir: this.deps.stateDir, preloadedInputPaths },
        );
      const result = await (limiter ? limiter.run(followUp.bindingKey, signal, runFallback) : runFallback());
      let postedMessageId: string | undefined;
      if (result.content?.trim() && typeof sdk.sendBotMessage === 'function') {
        const posted = await sdk.sendBotMessage({
          botId: followUp.agentId,
          channelId: followUp.baseEvent.channel.id,
          ...(threadId ? { threadId } : {}),
          content: result.content,
          standalone: true,
          adapterMeta: {
            ...(result.adapterMeta ?? {}),
            coalescedFromTurnIds: absorbedTurnIds,
            coalescedTriggerMessageIds: triggerMessageIds,
          },
        });
        postedMessageId = posted?.message?.id;
      }
      await Promise.resolve(
        provider.onTurnSettled?.({
          event: syntheticEvent,
          turn: fallbackTurn,
          completion: result,
          replyMessageId: postedMessageId,
          suppressedByLedger: false,
          uploadedAttachments: result.attachments ?? [],
          persistedOutputPaths: [],
          coalescedTriggerMessageIds: triggerMessageIds,
        }),
      ).catch(() => {});

      const released = this.coordinator.releaseTransitioning(followUp.bindingKey);
      if (released.extraItems.length > 0 && !this.deps.isDraining() && !signal.aborted) {
        const nextEntry = this.coordinator.buildPersistedInboxEntry(
          followUp.bindingKey,
          followUp.agentId,
          released.baseEvent ?? followUp.baseEvent,
          released.extraItems,
        );
        journal.save(nextEntry);
        this.recoverPersistedInbox(nextEntry, sdk, sendProgressOverWs, getGatewayToken);
      } else {
        journal.remove(followUp.inboxJournalId);
      }
    } finally {
      this.activeAbsorptions -= 1;
      this.deps.onActivity();
      this.deps.onWorkStateChanged();
    }
  }

  /**
   * Synchronously check whether a BUSY thread turn qualifies for parallel
   * Read-Only Sidecar execution (strict read-only sandbox, isolated ephemeral
   * bindingKey, zero main-session mutation). Returns `null` to fall through to
   * Live Steer / Single-Inbox Coalesce.
   */
  tryAdmitReadOnlySidecar(
    turn: PendingTurn,
    event: BotTurnRequestedEvent,
    decision: Extract<AdmitTurnDecision, { kind: 'busy' }>,
  ): AdmittedReadOnlySidecar | null {
    if (this.deps.signal.aborted || this.deps.isDraining()) return null;
    if (decision.transitioning) return null;
    if (!this.deps.provider.supportsReadOnlySidecar?.(turn.agentId, event)) return null;
    const maxSidecars = resolveMaxReadOnlySidecarsPerBinding();
    if (maxSidecars <= 0) return null;
    const classification = classifyReadOnlySidecarIntent(event);
    if (!classification.eligible) return null;

    const admitted = this.coordinator.admitReadOnlySidecar({
      bindingKey: turn.bindingKey,
      turnId: turn.messageId,
      maxSidecars,
    });
    if (!admitted.admitted) return null;

    const sidecarBindingKey = buildReadOnlySidecarBindingKey(turn.bindingKey, turn.messageId);
    const sidecarTurn: PendingTurn = {
      ...turn,
      bindingKey: sidecarBindingKey,
    };
    const prefixInfo = stripReadOnlySidecarPrefix(event.triggerMessage.content ?? '');
    const sidecarEvent: BotTurnRequestedEvent = prefixInfo.explicit
      ? {
          ...event,
          triggerMessage: {
            ...event.triggerMessage,
            content: prefixInfo.cleaned,
          },
        }
      : event;

    return {
      turn: sidecarTurn,
      event: sidecarEvent,
      parentBindingKey: turn.bindingKey,
      hostTurnId: admitted.hostTurnId,
      activeSidecarCount: admitted.activeSidecarCount,
    };
  }

  handleBusyInboundTurn(
    turn: PendingTurn,
    event: BotTurnRequestedEvent,
    initialDecision: Extract<AdmitTurnDecision, { kind: 'busy' }>,
    sdk: BubaiClient,
    sendProgressOverWs?: (botId: string, turnMessageId: string, snapshot: AgentProgressSnapshot) => boolean,
    getGatewayToken?: () => string | undefined,
  ): void {
    const { signal, journal, sendLedger, provider } = this.deps;
    if (signal.aborted || this.deps.isDraining()) return;
    const arrivedAt = Date.now();
    this.activeAbsorptions += 1;
    const prevChain = this.busyAdmissionChainByBinding.get(turn.bindingKey) ?? Promise.resolve();
    const runAdmission = async () => {
      let localInputPaths: string[] = [];
      if (event.triggerMessage.attachments?.length && this.deps.stateDir) {
        try {
          localInputPaths = await downloadEventAttachmentsToStore({
            event,
            sdk,
            signal,
            stateDir: this.deps.stateDir,
          });
        } catch (err) {
          if (signal.aborted) return;
          console.warn(
            JSON.stringify({
              ts: new Date().toISOString(),
              event: 'bridge.absorbed_attachment_download_failed',
              agentId: turn.agentId,
              messageId: turn.messageId,
              error: this.deps.formatErrorWithCause(err),
            }),
          );
        }
      }
      if (signal.aborted) return;

      const entry: CoalescedInboxEntry = {
        turnId: turn.messageId,
        triggerMessage: event.triggerMessage,
        localInputPaths,
        arrivedAt,
      };

      const startDirectlyIfIdle = (): boolean => {
        const retryDecision = this.coordinator.admit({
          bindingKey: turn.bindingKey,
          turnId: turn.messageId,
          agentId: turn.agentId,
          event,
        });
        if (retryDecision.kind === 'run_now') {
          this.deps.clearCrossDaemonTurnActivity(this.deps.stateDir, turn.messageId);
          journal.save(turn);
          this.deps.trackTurn(
            turn.messageId,
            sdk,
            () => ({ turn, event }),
            sendProgressOverWs,
            getGatewayToken,
            { preloadedInputPaths: localInputPaths, alreadyAdmitted: true },
          );
          return true;
        }
        return false;
      };

      if (!this.coordinator.isActive(turn.bindingKey) && startDirectlyIfIdle()) {
        return;
      }

      const currentHostTurnId =
        this.coordinator.getActiveTurnId(turn.bindingKey) ?? initialDecision.activeTurnId;
      const canTrySteer =
        !sendLedger.hasFinal(currentHostTurnId) &&
        this.coordinator.isSteeringOpen(turn.bindingKey, currentHostTurnId) &&
        Boolean(provider.supportsLiveSteer?.(turn.agentId, event)) &&
        typeof provider.trySteerTurn === 'function';

      if (canTrySteer) {
        let recordedSteer: { ok: boolean; steeredCount: number } = { ok: false, steeredCount: 0 };
        const prevSteer = this.inFlightSteerByBinding.get(turn.bindingKey) ?? Promise.resolve();
        const steerWork = prevSteer
          .catch(() => {})
          .then(async () => {
            let steerResult: { accepted: boolean; reason?: string } = { accepted: false };
            try {
              steerResult = await provider.trySteerTurn!(turn.bindingKey, {
                turnId: turn.messageId,
                triggerMessage: event.triggerMessage,
                localInputPaths,
                event,
                arrivedAt: entry.arrivedAt,
              });
            } catch (err) {
              steerResult = { accepted: false, reason: this.deps.formatErrorWithCause(err) };
            }
            if (steerResult.accepted) {
              const recorded = this.coordinator.recordSteered(
                turn.bindingKey,
                currentHostTurnId,
                entry,
                event,
              );
              if (recorded.ok) {
                if (recorded.inboxJournalEntry) {
                  journal.save(recorded.inboxJournalEntry);
                }
                recordedSteer = { ok: true, steeredCount: recorded.steeredCount };
              }
            }
          });
        const trackedSteer = steerWork.finally(() => {
          if (this.inFlightSteerByBinding.get(turn.bindingKey) === trackedSteer) {
            this.inFlightSteerByBinding.delete(turn.bindingKey);
          }
        });
        this.inFlightSteerByBinding.set(turn.bindingKey, trackedSteer);
        await trackedSteer;

        if (recordedSteer.ok) {
          const recovered = this.coordinator.wasSteerRecovered(turn.bindingKey, turn.messageId);
          await this.absorbRedundantTurn(
            sdk,
            turn.messageId,
            currentHostTurnId,
            recovered ? 'coalesce' : 'steer',
          );
          if (!recovered) {
            const sender = event.triggerMessage.senderName?.trim() || '用户';
            const notice =
              recordedSteer.steeredCount > 1
                ? `已实时注入 ${recordedSteer.steeredCount} 条补充消息`
                : `已实时注入来自 ${sender} 的补充消息`;
            void this.deps
              .reportExplicitProgress(currentHostTurnId, notice, 'coordinator:steer')
              .catch(() => {});
          }
          return;
        }
      }

      // Single-Inbox Coalesce fallback (oneshot CLI, closed steering window, or rejected steer).
      let enqueued = this.coordinator.enqueueInbox(turn.bindingKey, entry, event);
      if (!enqueued) {
        if (startDirectlyIfIdle()) return;
        enqueued = this.coordinator.enqueueInbox(turn.bindingKey, entry, event);
        if (!enqueued) {
          if (startDirectlyIfIdle()) return;
          return;
        }
      }
      journal.save(enqueued.inboxJournalEntry);
      await this.absorbRedundantTurn(sdk, turn.messageId, enqueued.hostTurnId, 'coalesce');
      if (!enqueued.transitioning) {
        void this.deps
          .reportExplicitProgress(
            enqueued.hostTurnId,
            `已收到 ${enqueued.count} 条补充，本轮结束后自动合并续接`,
            'coordinator:inbox',
          )
          .catch(() => {});
      }
    };
    const chained = prevChain
      .catch(() => {})
      .then(runAdmission)
      .catch((error) => {
        if (!signal.aborted) {
          console.error('Bridge could not absorb inbound message', turn.messageId, error);
        }
      })
      .finally(() => {
        if (this.busyAdmissionChainByBinding.get(turn.bindingKey) === chained) {
          this.busyAdmissionChainByBinding.delete(turn.bindingKey);
        }
        this.activeAbsorptions -= 1;
        this.deps.onActivity();
        this.deps.onWorkStateChanged();
      });
    this.busyAdmissionChainByBinding.set(turn.bindingKey, chained);
  }
}

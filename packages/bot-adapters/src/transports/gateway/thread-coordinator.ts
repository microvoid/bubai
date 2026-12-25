import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import {
  coalescedInboxMessageId,
  type CoalescedInboxEntry,
  type PendingTurn,
} from './turn-journal.js';

export type CoalescedInboxJournalTurn = Extract<PendingTurn, { stage: 'coalesced_inbox' }>;

export type AdmitTurnDecision =
  | { kind: 'run_now' }
  | {
      kind: 'busy';
      activeTurnId: string;
      steeringOpen: boolean;
      transitioning: boolean;
    };

export interface FollowUpBatch {
  bindingKey: string;
  agentId: string;
  parentTurnId: string;
  baseEvent: BotTurnRequestedEvent;
  items: CoalescedInboxEntry[];
  inboxJournalId: string;
  inboxJournalEntry: CoalescedInboxJournalTurn;
}

interface BindingSlot {
  bindingKey: string;
  agentId: string;
  activeTurnId: string;
  steeringOpen: boolean;
  transitioning: boolean;
  steeredItems: Map<string, CoalescedInboxEntry>;
  pendingBatch: CoalescedInboxEntry[];
  baseEvent: BotTurnRequestedEvent;
}

function appendUniqueInboxItem(
  batch: CoalescedInboxEntry[],
  item: CoalescedInboxEntry,
  position: 'end' | 'front' = 'end',
): boolean {
  const duplicate = batch.some(
    (existing) =>
      existing.turnId === item.turnId ||
      (existing.triggerMessage.id &&
        item.triggerMessage.id &&
        existing.triggerMessage.id === item.triggerMessage.id),
  );
  if (duplicate) return false;
  if (position === 'front') {
    batch.unshift(item);
  } else {
    batch.push(item);
  }
  return true;
}

function buildInboxJournalEntry(
  slot: Pick<BindingSlot, 'bindingKey' | 'agentId' | 'activeTurnId' | 'baseEvent'>,
  items: CoalescedInboxEntry[],
  ownerTurnId?: string,
): CoalescedInboxJournalTurn {
  return {
    stage: 'coalesced_inbox',
    messageId: coalescedInboxMessageId(slot.bindingKey),
    agentId: slot.agentId,
    bindingKey: slot.bindingKey,
    ownerPid: process.pid,
    createdAt: Date.now(),
    ...(ownerTurnId ? { ownerTurnId } : {}),
    baseEvent: slot.baseEvent,
    items: items.map((item) => ({
      ...item,
      localInputPaths: [...item.localInputPaths],
    })),
  };
}

/**
 * Per-`bindingKey` coordinator eliminating FIFO thread queues:
 * - IDLE: zero-debounce immediate execution (`run_now`)
 * - BUSY: Live Steer when supported & steering window is open; atomic fallback
 *   to a single durable Pending Inbox (`pendingBatch`) that triggers at most 1
 *   merged follow-up turn after the active turn settles.
 * - Strictly isolated by `bindingKey = [scope, botId, channelId, threadId]`.
 */
export class ThreadTurnCoordinator {
  private readonly slots = new Map<string, BindingSlot>();

  isActive(bindingKey: string): boolean {
    return this.slots.has(bindingKey);
  }

  getActiveTurnId(bindingKey: string): string | undefined {
    const slot = this.slots.get(bindingKey);
    return slot && !slot.transitioning ? slot.activeTurnId : undefined;
  }

  isSteeringOpen(bindingKey: string, turnId?: string): boolean {
    const slot = this.slots.get(bindingKey);
    if (!slot || slot.transitioning || !slot.steeringOpen) return false;
    return turnId === undefined || slot.activeTurnId === turnId;
  }

  getPendingCount(bindingKey: string): number {
    return this.slots.get(bindingKey)?.pendingBatch.length ?? 0;
  }

  /**
   * Synchronously admit a turn for `bindingKey`.
   * Returns `{ kind: 'run_now' }` when idle (0ms delay), or `{ kind: 'busy', ... }`
   * when another turn is active or transitioning to a follow-up on the same key.
   */
  admit(params: {
    bindingKey: string;
    turnId: string;
    agentId: string;
    event: BotTurnRequestedEvent;
  }): AdmitTurnDecision {
    const existing = this.slots.get(params.bindingKey);
    if (!existing) {
      this.slots.set(params.bindingKey, {
        bindingKey: params.bindingKey,
        agentId: params.agentId,
        activeTurnId: params.turnId,
        steeringOpen: false,
        transitioning: false,
        steeredItems: new Map(),
        pendingBatch: [],
        baseEvent: params.event,
      });
      return { kind: 'run_now' };
    }
    return {
      kind: 'busy',
      activeTurnId: existing.activeTurnId,
      steeringOpen: existing.steeringOpen && !existing.transitioning,
      transitioning: existing.transitioning,
    };
  }

  /** Open the live-steer window once the active turn actually starts executing. */
  markExecutionStarted(bindingKey: string, turnId: string): void {
    const slot = this.slots.get(bindingKey);
    if (!slot || slot.transitioning || slot.activeTurnId !== turnId) return;
    slot.steeringOpen = true;
  }

  /** Close the live-steer window as soon as the active turn finishes executing. */
  closeSteeringWindow(bindingKey: string, turnId: string): void {
    const slot = this.slots.get(bindingKey);
    if (!slot || slot.activeTurnId !== turnId) return;
    slot.steeringOpen = false;
  }

  /**
   * Record a message that was accepted by `provider.trySteerTurn()` on `hostTurnId`.
   * Returns `{ ok: false }` if the host turn already finished or changed, allowing
   * the caller to fall back cleanly without dropping the message.
   */
  recordSteered(
    bindingKey: string,
    hostTurnId: string,
    item: CoalescedInboxEntry,
  ): { ok: boolean; steeredCount: number } {
    const slot = this.slots.get(bindingKey);
    if (!slot || slot.transitioning || slot.activeTurnId !== hostTurnId) {
      return { ok: false, steeredCount: 0 };
    }
    slot.steeredItems.set(item.turnId, {
      ...item,
      localInputPaths: [...item.localInputPaths],
    });
    return { ok: true, steeredCount: slot.steeredItems.size };
  }

  /**
   * Enqueue an absorbed message into the active slot's Single Pending Inbox.
   * Returns `null` if the bindingKey has become IDLE (caller should run the turn
   * directly instead of absorbing it!).
   */
  enqueueInbox(
    bindingKey: string,
    item: CoalescedInboxEntry,
    event: BotTurnRequestedEvent,
  ): {
    count: number;
    hostTurnId: string;
    transitioning: boolean;
    inboxJournalEntry: CoalescedInboxJournalTurn;
  } | null {
    const slot = this.slots.get(bindingKey);
    if (!slot) return null;
    slot.baseEvent = event;
    appendUniqueInboxItem(slot.pendingBatch, {
      ...item,
      localInputPaths: [...item.localInputPaths],
    });
    const ownerTurnId = slot.transitioning ? undefined : slot.activeTurnId;
    return {
      count: slot.pendingBatch.length,
      hostTurnId: slot.activeTurnId,
      transitioning: slot.transitioning,
      inboxJournalEntry: buildInboxJournalEntry(slot, slot.pendingBatch, ownerTurnId),
    };
  }

  /**
   * Reconcile steered items after the engine finishes executing `turnId`, BEFORE
   * `onTurnSettled` records seen IDs.
   * Any `unconsumedSteerTurnIds` (e.g. PiBot millisecond race at `agent_end`) are
   * atomically prepended to `pendingBatch` so they run in the follow-up turn and
   * are NOT marked as consumed/seen.
   */
  reconcileSteers(
    bindingKey: string,
    turnId: string,
    unconsumedSteerTurnIds: readonly string[] = [],
  ): {
    consumedSteerTriggerIds: string[];
    recoveredCount: number;
    inboxJournalEntry?: CoalescedInboxJournalTurn;
  } {
    const slot = this.slots.get(bindingKey);
    if (!slot || slot.activeTurnId !== turnId) {
      return { consumedSteerTriggerIds: [], recoveredCount: 0 };
    }
    slot.steeringOpen = false;
    const unconsumedSet = new Set(unconsumedSteerTurnIds);
    const recovered: CoalescedInboxEntry[] = [];
    const consumedSteerTriggerIds: string[] = [];

    for (const [steeredTurnId, entry] of slot.steeredItems.entries()) {
      if (unconsumedSet.has(steeredTurnId) || unconsumedSet.has(entry.triggerMessage.id)) {
        recovered.push(entry);
      } else if (entry.triggerMessage.id) {
        consumedSteerTriggerIds.push(entry.triggerMessage.id);
      }
    }
    slot.steeredItems.clear();

    // Preserve chronological arrival order ahead of later inbox items.
    for (let i = recovered.length - 1; i >= 0; i -= 1) {
      appendUniqueInboxItem(slot.pendingBatch, recovered[i]!, 'front');
    }

    const inboxJournalEntry =
      slot.pendingBatch.length > 0
        ? buildInboxJournalEntry(slot, slot.pendingBatch, turnId)
        : undefined;

    return {
      consumedSteerTriggerIds,
      recoveredCount: recovered.length,
      ...(inboxJournalEntry ? { inboxJournalEntry } : {}),
    };
  }

  /**
   * Complete `turnId` and either atomically reserve the slot in `transitioning`
   * state with the merged `FollowUpBatch`, or release the slot when idle.
   */
  takeFollowUpOrRelease(bindingKey: string, turnId: string): FollowUpBatch | undefined {
    const slot = this.slots.get(bindingKey);
    if (!slot || slot.activeTurnId !== turnId) return undefined;

    if (slot.pendingBatch.length === 0) {
      this.slots.delete(bindingKey);
      return undefined;
    }

    const items = slot.pendingBatch.map((item) => ({
      ...item,
      localInputPaths: [...item.localInputPaths],
    }));
    slot.pendingBatch = [];
    slot.steeredItems.clear();
    slot.steeringOpen = false;
    slot.transitioning = true;
    slot.activeTurnId = `__followup_pending__:${turnId}`;

    const inboxJournalEntry = buildInboxJournalEntry(slot, items, turnId);
    return {
      bindingKey: slot.bindingKey,
      agentId: slot.agentId,
      parentTurnId: turnId,
      baseEvent: slot.baseEvent,
      items,
      inboxJournalId: inboxJournalEntry.messageId,
      inboxJournalEntry,
    };
  }

  /**
   * Transition a reserved `transitioning` slot into the concrete follow-up turn.
   * Any items that arrived during the async `createBotFollowupTurn` call stay in
   * `slot.pendingBatch` and will be processed automatically on the next cycle.
   */
  activateFollowUp(
    bindingKey: string,
    newTurnId: string,
    baseEvent: BotTurnRequestedEvent,
  ): void {
    const slot = this.slots.get(bindingKey);
    if (!slot) {
      this.slots.set(bindingKey, {
        bindingKey,
        agentId: baseEvent.botId,
        activeTurnId: newTurnId,
        steeringOpen: false,
        transitioning: false,
        steeredItems: new Map(),
        pendingBatch: [],
        baseEvent,
      });
      return;
    }
    slot.activeTurnId = newTurnId;
    slot.transitioning = false;
    slot.steeringOpen = false;
    slot.steeredItems.clear();
    slot.baseEvent = baseEvent;
  }

  /**
   * Reserve a slot in `transitioning` state when recovering a persisted
   * `stage: 'coalesced_inbox'` journal entry after daemon restart.
   * If the binding is already active, merges items into its pending inbox instead.
   */
  reserveForRecovery(entry: CoalescedInboxJournalTurn): {
    reserved: boolean;
    mergedInboxJournalEntry?: CoalescedInboxJournalTurn;
  } {
    const existing = this.slots.get(entry.bindingKey);
    if (existing) {
      for (const item of entry.items) {
        appendUniqueInboxItem(existing.pendingBatch, {
          ...item,
          localInputPaths: [...item.localInputPaths],
        });
      }
      return {
        reserved: false,
        mergedInboxJournalEntry: buildInboxJournalEntry(
          existing,
          existing.pendingBatch,
          existing.transitioning ? undefined : existing.activeTurnId,
        ),
      };
    }
    this.slots.set(entry.bindingKey, {
      bindingKey: entry.bindingKey,
      agentId: entry.agentId,
      activeTurnId: `__recovery_pending__:${entry.messageId}`,
      steeringOpen: false,
      transitioning: true,
      steeredItems: new Map(),
      pendingBatch: [],
      baseEvent: entry.baseEvent,
    });
    return { reserved: true };
  }

  /**
   * Release a `transitioning` slot (e.g. when draining or after a fallback follow-up
   * completes without a server turnId), returning any extra items that arrived during
   * the transition so they can be persisted or run next.
   */
  releaseTransitioning(bindingKey: string): {
    extraItems: CoalescedInboxEntry[];
    baseEvent?: BotTurnRequestedEvent;
    agentId?: string;
  } {
    const slot = this.slots.get(bindingKey);
    if (!slot || !slot.transitioning) return { extraItems: [] };
    const extraItems = slot.pendingBatch.map((item) => ({
      ...item,
      localInputPaths: [...item.localInputPaths],
    }));
    const { baseEvent, agentId } = slot;
    this.slots.delete(bindingKey);
    return { extraItems, baseEvent, agentId };
  }

  /** Build a merged journal entry combining `baseItems` and any `extraItems` safely. */
  buildPersistedInboxEntry(
    bindingKey: string,
    agentId: string,
    baseEvent: BotTurnRequestedEvent,
    baseItems: readonly CoalescedInboxEntry[],
    extraItems: readonly CoalescedInboxEntry[] = [],
    ownerTurnId?: string,
  ): CoalescedInboxJournalTurn {
    const combined: CoalescedInboxEntry[] = [];
    for (const item of [...baseItems, ...extraItems]) {
      appendUniqueInboxItem(combined, {
        ...item,
        localInputPaths: [...item.localInputPaths],
      });
    }
    return buildInboxJournalEntry(
      { bindingKey, agentId, activeTurnId: ownerTurnId ?? '', baseEvent },
      combined,
      ownerTurnId,
    );
  }
}

import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import {
  DEFAULT_MAX_READONLY_SIDECARS_PER_BINDING,
} from './read-only-sidecar.js';
import {
  coalescedInboxMessageId,
  type CoalescedInboxEntry,
  type PendingTurn,
} from './turn-journal.js';

export type CoalescedInboxJournalTurn = Extract<PendingTurn, { stage: 'coalesced_inbox' }>;

export type ReadOnlySidecarAdmitResult =
  | { admitted: true; hostTurnId: string; activeSidecarCount: number }
  | { admitted: false; reason: 'not_busy' | 'transitioning' | 'cap_reached' | 'duplicate' };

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
  reconciled: boolean;
  transitioning: boolean;
  steeredItems: Map<string, CoalescedInboxEntry>;
  recoveredSteerTurnIds: Set<string>;
  activeItemTurnIds: Set<string>;
  activeItemTriggerIds: Set<string>;
  activeSidecarTurnIds: Set<string>;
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
  handedOff?: boolean,
): CoalescedInboxJournalTurn {
  return {
    stage: 'coalesced_inbox',
    messageId: coalescedInboxMessageId(slot.bindingKey),
    agentId: slot.agentId,
    bindingKey: slot.bindingKey,
    ...(handedOff ? { handedOff: true } : { ownerPid: process.pid }),
    createdAt: Date.now(),
    ...(ownerTurnId ? { ownerTurnId } : {}),
    baseEvent: slot.baseEvent,
    items: items.map((item) => ({
      ...item,
      localInputPaths: [...item.localInputPaths],
    })),
  };
}

function buildDurableSlotInboxEntry(
  slot: BindingSlot,
  ownerTurnId?: string,
): CoalescedInboxJournalTurn {
  const combined: CoalescedInboxEntry[] = [];
  for (const item of slot.steeredItems.values()) {
    appendUniqueInboxItem(combined, item);
  }
  for (const item of slot.pendingBatch) {
    appendUniqueInboxItem(combined, item);
  }
  return buildInboxJournalEntry(slot, combined, ownerTurnId);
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
  private readonly sidecarParentByTurnId = new Map<string, string>();

  isActive(bindingKey: string): boolean {
    return this.slots.has(bindingKey);
  }

  getActiveSidecarCount(bindingKey: string): number {
    return this.slots.get(bindingKey)?.activeSidecarTurnIds.size ?? 0;
  }

  /**
   * Admit a concurrent Read-Only Sidecar turn for an actively running (non-transitioning)
   * `bindingKey` without modifying its primary lock, steering queue, or pending inbox.
   */
  admitReadOnlySidecar(params: {
    bindingKey: string;
    turnId: string;
    maxSidecars?: number;
  }): ReadOnlySidecarAdmitResult {
    const slot = this.slots.get(params.bindingKey);
    if (!slot) {
      return { admitted: false, reason: 'not_busy' };
    }
    if (slot.transitioning || slot.reconciled) {
      return { admitted: false, reason: 'transitioning' };
    }
    if (slot.activeSidecarTurnIds.has(params.turnId) || this.sidecarParentByTurnId.has(params.turnId)) {
      return { admitted: false, reason: 'duplicate' };
    }
    const maxSidecars = params.maxSidecars ?? DEFAULT_MAX_READONLY_SIDECARS_PER_BINDING;
    if (maxSidecars <= 0 || slot.activeSidecarTurnIds.size >= maxSidecars) {
      return { admitted: false, reason: 'cap_reached' };
    }
    slot.activeSidecarTurnIds.add(params.turnId);
    this.sidecarParentByTurnId.set(params.turnId, params.bindingKey);
    return {
      admitted: true,
      hostTurnId: slot.activeTurnId,
      activeSidecarCount: slot.activeSidecarTurnIds.size,
    };
  }

  /** Release a completed/aborted Read-Only Sidecar turn (safe even if host slot already finished). */
  releaseReadOnlySidecar(turnId: string): void {
    const parentBindingKey = this.sidecarParentByTurnId.get(turnId);
    if (!parentBindingKey) return;
    this.sidecarParentByTurnId.delete(turnId);
    this.slots.get(parentBindingKey)?.activeSidecarTurnIds.delete(turnId);
  }

  getActiveTurnId(bindingKey: string): string | undefined {
    const slot = this.slots.get(bindingKey);
    return slot && !slot.transitioning ? slot.activeTurnId : undefined;
  }

  isSteeringOpen(bindingKey: string, turnId?: string): boolean {
    const slot = this.slots.get(bindingKey);
    if (!slot || slot.transitioning || slot.reconciled || !slot.steeringOpen) return false;
    return turnId === undefined || slot.activeTurnId === turnId;
  }

  getPendingCount(bindingKey: string): number {
    return this.slots.get(bindingKey)?.pendingBatch.length ?? 0;
  }

  wasSteerRecovered(bindingKey: string, turnId: string): boolean {
    return Boolean(this.slots.get(bindingKey)?.recoveredSteerTurnIds.has(turnId));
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
        reconciled: false,
        transitioning: false,
        steeredItems: new Map(),
        recoveredSteerTurnIds: new Set(),
        activeItemTurnIds: new Set([params.turnId]),
        activeItemTriggerIds: new Set(
          params.event.triggerMessage.id ? [params.event.triggerMessage.id] : [],
        ),
        activeSidecarTurnIds: new Set(),
        pendingBatch: [],
        baseEvent: params.event,
      });
      return { kind: 'run_now' };
    }
    return {
      kind: 'busy',
      activeTurnId: existing.activeTurnId,
      steeringOpen: existing.steeringOpen && !existing.transitioning && !existing.reconciled,
      transitioning: existing.transitioning,
    };
  }

  /** Open the live-steer window once the active turn actually starts executing. */
  markExecutionStarted(bindingKey: string, turnId: string): void {
    const slot = this.slots.get(bindingKey);
    if (!slot || slot.transitioning || slot.reconciled || slot.activeTurnId !== turnId) return;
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
   * Rejects if the host turn already reconciled, transitioned, or changed, so the
   * caller cleanly falls back to `enqueueInbox` without dropping the message.
   * Also returns a durable journal entry covering steered + pending items so a
   * daemon crash before host settlement never loses steered messages.
   */
  recordSteered(
    bindingKey: string,
    hostTurnId: string,
    item: CoalescedInboxEntry,
    event?: BotTurnRequestedEvent,
  ): { ok: boolean; steeredCount: number; inboxJournalEntry?: CoalescedInboxJournalTurn } {
    const slot = this.slots.get(bindingKey);
    if (!slot || slot.transitioning || slot.reconciled || slot.activeTurnId !== hostTurnId) {
      return { ok: false, steeredCount: 0 };
    }
    if (event) {
      slot.baseEvent = event;
    }
    slot.steeredItems.set(item.turnId, {
      ...item,
      localInputPaths: [...item.localInputPaths],
    });
    return {
      ok: true,
      steeredCount: slot.steeredItems.size,
      inboxJournalEntry: buildDurableSlotInboxEntry(slot, hostTurnId),
    };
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
      inboxJournalEntry: buildDurableSlotInboxEntry(slot, ownerTurnId),
    };
  }

  /**
   * Reconcile steered items after the engine finishes executing `turnId`, BEFORE
   * `onTurnSettled` records seen IDs.
   * Any `unconsumedSteerTurnIds` (e.g. PiBot millisecond race at `agent_end`) or
   * all steered items when `recoverAll` is true (e.g. host turn failed/timed out)
   * are atomically prepended to `pendingBatch` so they run in the follow-up turn
   * and are NOT marked as consumed/seen.
   */
  reconcileSteers(
    bindingKey: string,
    turnId: string,
    unconsumedSteerTurnIds: readonly string[] = [],
    opts?: { recoverAll?: boolean },
  ): {
    hadSteeredItems: boolean;
    consumedSteerTriggerIds: string[];
    recoveredSteerTriggerIds: string[];
    recoveredCount: number;
    inboxJournalId: string;
    inboxJournalEntry?: CoalescedInboxJournalTurn;
  } {
    const inboxJournalId = coalescedInboxMessageId(bindingKey);
    const slot = this.slots.get(bindingKey);
    if (!slot || slot.activeTurnId !== turnId) {
      return {
        hadSteeredItems: false,
        consumedSteerTriggerIds: [],
        recoveredSteerTriggerIds: [],
        recoveredCount: 0,
        inboxJournalId,
      };
    }
    slot.steeringOpen = false;
    slot.reconciled = true;
    const hadSteeredItems = slot.steeredItems.size > 0;
    const unconsumedSet = new Set(unconsumedSteerTurnIds);
    const recovered: CoalescedInboxEntry[] = [];
    const consumedSteerTriggerIds: string[] = [];
    const recoveredSteerTriggerIds: string[] = [];

    for (const [steeredTurnId, entry] of slot.steeredItems.entries()) {
      if (
        opts?.recoverAll ||
        unconsumedSet.has(steeredTurnId) ||
        unconsumedSet.has(entry.triggerMessage.id)
      ) {
        recovered.push(entry);
        slot.recoveredSteerTurnIds.add(steeredTurnId);
        if (entry.triggerMessage.id) {
          recoveredSteerTriggerIds.push(entry.triggerMessage.id);
        }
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
      hadSteeredItems,
      consumedSteerTriggerIds,
      recoveredSteerTriggerIds,
      recoveredCount: recovered.length,
      inboxJournalId,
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
    slot.recoveredSteerTurnIds.clear();
    slot.activeItemTurnIds = new Set(items.map((item) => item.turnId));
    slot.activeItemTriggerIds = new Set(
      items.map((item) => item.triggerMessage.id).filter(Boolean),
    );
    slot.steeringOpen = false;
    slot.reconciled = false;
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
    activeItems?: readonly CoalescedInboxEntry[],
  ): void {
    const slot = this.slots.get(bindingKey);
    if (!slot) {
      this.slots.set(bindingKey, {
        bindingKey,
        agentId: baseEvent.botId,
        activeTurnId: newTurnId,
        steeringOpen: false,
        reconciled: false,
        transitioning: false,
        steeredItems: new Map(),
        recoveredSteerTurnIds: new Set(),
        activeItemTurnIds: new Set([
          newTurnId,
          ...(activeItems ?? []).map((item) => item.turnId),
        ]),
        activeItemTriggerIds: new Set(
          [
            baseEvent.triggerMessage.id,
            ...(activeItems ?? []).map((item) => item.triggerMessage.id),
          ].filter(Boolean),
        ),
        activeSidecarTurnIds: new Set(),
        pendingBatch: [],
        baseEvent,
      });
      return;
    }
    slot.activeTurnId = newTurnId;
    slot.transitioning = false;
    slot.steeringOpen = false;
    slot.reconciled = false;
    slot.steeredItems.clear();
    slot.recoveredSteerTurnIds.clear();
    slot.baseEvent = baseEvent;
    slot.activeItemTurnIds.add(newTurnId);
    if (activeItems?.length) {
      for (const item of activeItems) {
        slot.activeItemTurnIds.add(item.turnId);
        if (item.triggerMessage.id) {
          slot.activeItemTriggerIds.add(item.triggerMessage.id);
        }
      }
    }
  }

  /**
   * Reserve a slot in `transitioning` state when recovering a persisted
   * `stage: 'coalesced_inbox'` journal entry after daemon restart or reconnect.
   * If the binding is already active, skips items already executing in the active
   * turn/steers/pendingBatch (preventing duplicate follow-ups on WS reconnect!) and
   * merges only genuinely new items.
   */
  reserveForRecovery(entry: CoalescedInboxJournalTurn): {
    reserved: boolean;
    mergedInboxJournalEntry?: CoalescedInboxJournalTurn;
  } {
    const existing = this.slots.get(entry.bindingKey);
    if (existing) {
      let added = 0;
      for (const item of entry.items) {
        const alreadyActive =
          existing.activeItemTurnIds.has(item.turnId) ||
          (Boolean(item.triggerMessage.id) &&
            existing.activeItemTriggerIds.has(item.triggerMessage.id)) ||
          existing.steeredItems.has(item.turnId) ||
          [...existing.steeredItems.values()].some(
            (s) => Boolean(item.triggerMessage.id) && s.triggerMessage.id === item.triggerMessage.id,
          );
        if (alreadyActive) continue;
        if (
          appendUniqueInboxItem(existing.pendingBatch, {
            ...item,
            localInputPaths: [...item.localInputPaths],
          })
        ) {
          added += 1;
        }
      }
      if (added === 0) {
        return { reserved: false };
      }
      return {
        reserved: false,
        mergedInboxJournalEntry: buildDurableSlotInboxEntry(
          existing,
          existing.transitioning ? undefined : existing.activeTurnId,
        ),
      };
    }
    this.slots.set(entry.bindingKey, {
      bindingKey: entry.bindingKey,
      agentId: entry.agentId,
      activeTurnId: `__recovery_pending__:${entry.messageId}`,
      steeringOpen: false,
      reconciled: false,
      transitioning: true,
      steeredItems: new Map(),
      recoveredSteerTurnIds: new Set(),
      activeItemTurnIds: new Set(entry.items.map((item) => item.turnId)),
      activeItemTriggerIds: new Set(
        entry.items.map((item) => item.triggerMessage.id).filter(Boolean),
      ),
      activeSidecarTurnIds: new Set(),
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
    ownerTurnIdOrOpts?: string | { ownerTurnId?: string; handedOff?: boolean },
  ): CoalescedInboxJournalTurn {
    const combined: CoalescedInboxEntry[] = [];
    for (const item of [...baseItems, ...extraItems]) {
      appendUniqueInboxItem(combined, {
        ...item,
        localInputPaths: [...item.localInputPaths],
      });
    }
    const opts =
      typeof ownerTurnIdOrOpts === 'string'
        ? { ownerTurnId: ownerTurnIdOrOpts }
        : (ownerTurnIdOrOpts ?? {});
    return buildInboxJournalEntry(
      { bindingKey, agentId, activeTurnId: opts.ownerTurnId ?? '', baseEvent },
      combined,
      opts.ownerTurnId,
      opts.handedOff,
    );
  }
}

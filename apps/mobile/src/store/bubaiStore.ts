import type {
  BootstrapPayload,
  BotmuxPendingAsk,
  BotmuxSession,
  Channel,
  ChatMessage,
  InstanceInfo,
  Participant,
  ProfileStatus,
  WsConnectionState,
} from '@bubai/chat-client';
import type { MobileAuthOrg, MobileAuthUser } from '@/services/auth';

export type SidebarGroups = NonNullable<BootstrapPayload['sidebarGroups']>;

export interface BubaiStateFields {
  hydrated: boolean;
  serverUrl: string | null;
  authToken: string | null;
  authUser: MobileAuthUser | null;
  authRequired: boolean;
  organizations: MobileAuthOrg[];
  activeOrgId: string | null;
  currentUserId: string;
  wsState: WsConnectionState;
  instance: InstanceInfo | null;
  sidebarGroups: SidebarGroups;
  channels: Channel[];
  participants: Participant[];
  sessions: BotmuxSession[];
  asks: BotmuxPendingAsk[];
  botmuxConnected: boolean;
  isLoading: boolean;
  error: string | null;
}

export interface BubaiStateSnapshot extends BubaiStateFields {
  readonly participantMap: ReadonlyMap<string, Participant>;
  readonly channelMap: ReadonlyMap<string, Channel>;
}

export interface BubaiAuthState {
  hydrated: boolean;
  serverUrl: string | null;
  authToken: string | null;
  authUser: MobileAuthUser | null;
  authRequired: boolean;
  organizations: MobileAuthOrg[];
  activeOrgId: string | null;
  currentUserId: string;
  instance: InstanceInfo | null;
  botmuxConnected: boolean;
}

export interface BubaiStatusState {
  isLoading: boolean;
  error: string | null;
}

export interface BubaiStoreApi {
  getSnapshot: () => BubaiStateSnapshot;
}

export const EMPTY_ORGANIZATIONS: MobileAuthOrg[] = [];
export const EMPTY_SIDEBAR_GROUPS: SidebarGroups = [];
export const EMPTY_CHANNELS: Channel[] = [];
export const EMPTY_PARTICIPANTS: Participant[] = [];
export const EMPTY_SESSIONS: BotmuxSession[] = [];
export const EMPTY_ASKS: BotmuxPendingAsk[] = [];

const EMPTY_CHANNEL_MAP: ReadonlyMap<string, Channel> = new Map();
const EMPTY_PARTICIPANT_MAP: ReadonlyMap<string, Participant> = new Map();

function buildChannelMap(channels: Channel[]): ReadonlyMap<string, Channel> {
  if (channels.length === 0) return EMPTY_CHANNEL_MAP;
  const map = new Map<string, Channel>();
  for (let i = 0; i < channels.length; i += 1) {
    const channel = channels[i];
    map.set(channel.id, channel);
  }
  return map;
}

function buildParticipantMap(participants: Participant[]): ReadonlyMap<string, Participant> {
  if (participants.length === 0) return EMPTY_PARTICIPANT_MAP;
  const map = new Map<string, Participant>();
  for (let i = 0; i < participants.length; i += 1) {
    const participant = participants[i];
    map.set(participant.id, participant);
  }
  return map;
}

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (
      !Object.prototype.hasOwnProperty.call(objB, key) ||
      !Object.is(objA[key], objB[key])
    ) {
      return false;
    }
  }
  return true;
}

export class BubaiStore implements BubaiStoreApi {
  private snapshot: BubaiStateSnapshot;
  private readonly listeners = new Set<() => void>();
  readonly api: BubaiStoreApi;

  constructor(initial: BubaiStateFields) {
    this.snapshot = {
      ...initial,
      channelMap: buildChannelMap(initial.channels),
      participantMap: buildParticipantMap(initial.participants),
    };
    this.api = { getSnapshot: this.getSnapshot };
  }

  readonly getSnapshot = (): BubaiStateSnapshot => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  setState(next: BubaiStateFields): boolean {
    const prev = this.snapshot;
    if (
      Object.is(prev.hydrated, next.hydrated) &&
      Object.is(prev.serverUrl, next.serverUrl) &&
      Object.is(prev.authToken, next.authToken) &&
      Object.is(prev.authUser, next.authUser) &&
      Object.is(prev.authRequired, next.authRequired) &&
      Object.is(prev.organizations, next.organizations) &&
      Object.is(prev.activeOrgId, next.activeOrgId) &&
      Object.is(prev.currentUserId, next.currentUserId) &&
      Object.is(prev.wsState, next.wsState) &&
      Object.is(prev.instance, next.instance) &&
      Object.is(prev.sidebarGroups, next.sidebarGroups) &&
      Object.is(prev.channels, next.channels) &&
      Object.is(prev.participants, next.participants) &&
      Object.is(prev.sessions, next.sessions) &&
      Object.is(prev.asks, next.asks) &&
      Object.is(prev.botmuxConnected, next.botmuxConnected) &&
      Object.is(prev.isLoading, next.isLoading) &&
      Object.is(prev.error, next.error)
    ) {
      return false;
    }

    const channelMap = Object.is(prev.channels, next.channels)
      ? prev.channelMap
      : buildChannelMap(next.channels);
    const participantMap = Object.is(prev.participants, next.participants)
      ? prev.participantMap
      : buildParticipantMap(next.participants);

    this.snapshot = {
      ...next,
      channelMap,
      participantMap,
    };

    if (this.listeners.size > 0) {
      for (const listener of this.listeners) {
        listener();
      }
    }
    return true;
  }
}

function isJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!isJsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  return arePlainObjectsEqual(
    a as Record<string, unknown>,
    b as Record<string, unknown>,
  );
}

function arePlainObjectsEqual(
  objA: Record<string, unknown>,
  objB: Record<string, unknown>,
): boolean {
  const keysA = Object.keys(objA);
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    const valA = objA[key];
    const valB = objB[key];
    if (valA === undefined && valB === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!isJsonEqual(valA, valB)) return false;
  }
  const keysB = Object.keys(objB);
  for (let i = 0; i < keysB.length; i += 1) {
    const key = keysB[i];
    if (objB[key] === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(objA, key)) return false;
  }
  return true;
}

function areStringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areProfileStatusesEqual(
  a: ProfileStatus | undefined,
  b: ProfileStatus | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.text === b.text && a.emoji === b.emoji && a.expiresAt === b.expiresAt;
}

export function areParticipantsEqual(a: Participant, b: Participant): boolean {
  if (Object.is(a, b)) return true;
  if (
    a.id !== b.id ||
    a.name !== b.name ||
    a.role !== b.role ||
    a.status !== b.status ||
    a.avatarUrl !== b.avatarUrl ||
    a.archived !== b.archived ||
    a.description !== b.description ||
    a.workingDir !== b.workingDir ||
    a.cliId !== b.cliId ||
    a.adapterType !== b.adapterType ||
    a.createdAt !== b.createdAt
  ) {
    return false;
  }
  if (!areProfileStatusesEqual(a.customStatus, b.customStatus)) return false;
  if (!areStringArraysEqual(a.capabilities, b.capabilities)) return false;
  // Also compare any runtime-attached fields (e.g. online, model, runtime)
  return arePlainObjectsEqual(
    a as unknown as Record<string, unknown>,
    b as unknown as Record<string, unknown>,
  );
}

export function reconcileParticipants(
  prev: Participant[],
  next: Participant[],
): Participant[] {
  if (prev === next) return prev;
  if (prev.length === 0 && next.length === 0) return prev;

  if (prev.length === next.length) {
    let allSame = true;
    for (let i = 0; i < next.length; i += 1) {
      if (!areParticipantsEqual(prev[i], next[i])) {
        allSame = false;
        break;
      }
    }
    if (allSame) return prev;
  }

  const prevById = new Map<string, Participant>();
  for (let i = 0; i < prev.length; i += 1) {
    prevById.set(prev[i].id, prev[i]);
  }

  let changed = prev.length !== next.length;
  const merged = new Array<Participant>(next.length);
  for (let i = 0; i < next.length; i += 1) {
    const incoming = next[i];
    const existing = prevById.get(incoming.id);
    if (existing && areParticipantsEqual(existing, incoming)) {
      merged[i] = existing;
      if (!changed && prev[i] !== existing) {
        changed = true;
      }
    } else {
      merged[i] = incoming;
      changed = true;
    }
  }
  return changed ? merged : prev;
}

export function areSessionsEqual(a: BotmuxSession, b: BotmuxSession): boolean {
  if (Object.is(a, b)) return true;
  if (
    a.sessionId !== b.sessionId ||
    a.state !== b.state ||
    a.status !== b.status ||
    a.lastActivityAt !== b.lastActivityAt ||
    a.lastMessageAt !== b.lastMessageAt ||
    a.title !== b.title ||
    a.channelId !== b.channelId ||
    a.channelName !== b.channelName ||
    a.channelKind !== b.channelKind ||
    a.botName !== b.botName ||
    a.cliId !== b.cliId ||
    a.larkAppId !== b.larkAppId ||
    a.workingDir !== b.workingDir ||
    a.spawnedAt !== b.spawnedAt
  ) {
    return false;
  }
  return arePlainObjectsEqual(
    a as unknown as Record<string, unknown>,
    b as unknown as Record<string, unknown>,
  );
}

export function reconcileSessions(
  prev: BotmuxSession[],
  next: BotmuxSession[],
): BotmuxSession[] {
  if (prev === next) return prev;
  if (prev.length === 0 && next.length === 0) return prev;

  if (prev.length === next.length) {
    let allSame = true;
    for (let i = 0; i < next.length; i += 1) {
      if (!areSessionsEqual(prev[i], next[i])) {
        allSame = false;
        break;
      }
    }
    if (allSame) return prev;
  }

  const prevById = new Map<string, BotmuxSession>();
  for (let i = 0; i < prev.length; i += 1) {
    prevById.set(prev[i].sessionId, prev[i]);
  }

  let changed = prev.length !== next.length;
  const merged = new Array<BotmuxSession>(next.length);
  for (let i = 0; i < next.length; i += 1) {
    const incoming = next[i];
    const existing = prevById.get(incoming.sessionId);
    if (existing && areSessionsEqual(existing, incoming)) {
      merged[i] = existing;
      if (!changed && prev[i] !== existing) {
        changed = true;
      }
    } else {
      merged[i] = incoming;
      changed = true;
    }
  }
  return changed ? merged : prev;
}

export function areAsksEqual(a: BotmuxPendingAsk, b: BotmuxPendingAsk): boolean {
  if (Object.is(a, b)) return true;
  if (
    a.askId !== b.askId ||
    a.larkAppId !== b.larkAppId ||
    a.permissionOwnerId !== b.permissionOwnerId ||
    a.channelId !== b.channelId ||
    a.threadId !== b.threadId ||
    a.sessionId !== b.sessionId ||
    a.botName !== b.botName ||
    a.title !== b.title ||
    a.prompt !== b.prompt ||
    a.createdAt !== b.createdAt
  ) {
    return false;
  }
  return arePlainObjectsEqual(
    a as unknown as Record<string, unknown>,
    b as unknown as Record<string, unknown>,
  );
}

export function reconcileAsks(
  prev: BotmuxPendingAsk[],
  next: BotmuxPendingAsk[],
): BotmuxPendingAsk[] {
  if (prev === next) return prev;
  if (prev.length === 0 && next.length === 0) return prev;

  if (prev.length === next.length) {
    let allSame = true;
    for (let i = 0; i < next.length; i += 1) {
      if (!areAsksEqual(prev[i], next[i])) {
        allSame = false;
        break;
      }
    }
    if (allSame) return prev;
  }

  const prevById = new Map<string, BotmuxPendingAsk>();
  for (let i = 0; i < prev.length; i += 1) {
    prevById.set(prev[i].askId, prev[i]);
  }

  let changed = prev.length !== next.length;
  const merged = new Array<BotmuxPendingAsk>(next.length);
  for (let i = 0; i < next.length; i += 1) {
    const incoming = next[i];
    const existing = prevById.get(incoming.askId);
    if (existing && areAsksEqual(existing, incoming)) {
      merged[i] = existing;
      if (!changed && prev[i] !== existing) {
        changed = true;
      }
    } else {
      merged[i] = incoming;
      changed = true;
    }
  }
  return changed ? merged : prev;
}

export function applyMessageCreatedToChannels(
  channels: Channel[],
  msg: ChatMessage,
  currentUserId: string,
): { channels: Channel[]; found: boolean } {
  const idx = channels.findIndex((c) => c.id === msg.channelId);
  if (idx === -1) return { channels, found: false };

  const target = channels[idx];
  const lastMessageAt = Math.max(target.lastMessageAt ?? 0, msg.createdAt);
  const isOwnHumanMessage = msg.senderRole === 'human' && msg.senderId === currentUserId;

  let nextChannel: Channel;
  if (isOwnHumanMessage) {
    if (target.lastMessageAt === lastMessageAt) {
      return { channels, found: true };
    }
    nextChannel = { ...target, lastMessageAt };
  } else if (msg.threadId) {
    const nextThreadUnreadCount = (target.threadUnreadCount || 0) + 1;
    if (
      target.lastMessageAt === lastMessageAt &&
      target.threadUnreadCount === nextThreadUnreadCount
    ) {
      return { channels, found: true };
    }
    nextChannel = {
      ...target,
      lastMessageAt,
      threadUnreadCount: nextThreadUnreadCount,
    };
  } else {
    const nextUnreadCount = (target.unreadCount || 0) + 1;
    const nextFirstUnreadMessageId = target.unreadCount
      ? target.firstUnreadMessageId
      : msg.id;
    if (
      target.lastMessageAt === lastMessageAt &&
      target.unreadCount === nextUnreadCount &&
      target.firstUnreadMessageId === nextFirstUnreadMessageId
    ) {
      return { channels, found: true };
    }
    nextChannel = {
      ...target,
      lastMessageAt,
      unreadCount: nextUnreadCount,
      firstUnreadMessageId: nextFirstUnreadMessageId,
    };
  }

  const next = channels.slice();
  next[idx] = nextChannel;
  return { channels: next, found: true };
}

export function applyChannelMembersUpdated(
  channels: Channel[],
  channelId: string,
  nextMemberIds: string[],
): { channels: Channel[]; found: boolean } {
  const idx = channels.findIndex((c) => c.id === channelId);
  if (idx === -1) return { channels, found: false };
  const target = channels[idx];
  if (areStringArraysEqual(target.memberIds, nextMemberIds)) {
    return { channels, found: true };
  }
  const next = channels.slice();
  next[idx] = { ...target, memberIds: nextMemberIds };
  return { channels: next, found: true };
}

const CHANNEL_USER_UNREAD_FIELDS = new Set([
  'unreadCount',
  'threadUnreadCount',
  'mentionCount',
  'markedUnread',
  'lastReadAt',
  'firstUnreadMessageId',
]);

export function applyChannelUpdated(
  channels: Channel[],
  incoming: Channel,
  currentUserId: string,
): Channel[] {
  const idx = channels.findIndex((c) => c.id === incoming.id);
  if (idx !== -1) {
    const target = channels[idx];
    const targetRec = target as unknown as Record<string, unknown>;
    const incomingRec = incoming as unknown as Record<string, unknown>;
    const keys = Object.keys(incomingRec);
    let changed = false;
    const metaPatch: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (CHANNEL_USER_UNREAD_FIELDS.has(key)) continue;
      metaPatch[key] = incomingRec[key];
      if (!changed && !isJsonEqual(targetRec[key], incomingRec[key])) {
        changed = true;
      }
    }
    if (!changed) return channels;
    const next = channels.slice();
    next[idx] = { ...target, ...(metaPatch as Partial<Channel>) };
    return next;
  }
  if (
    incoming.kind === 'dm' &&
    incoming.dmKey?.split('|').includes(`u:${currentUserId}`)
  ) {
    return [...channels, { ...incoming, unreadCount: incoming.unreadCount || 0 }];
  }
  return channels;
}

export function applyChannelDeleted(channels: Channel[], channelId: string): Channel[] {
  const idx = channels.findIndex((c) => c.id === channelId);
  if (idx === -1) return channels;
  const next = channels.slice();
  next.splice(idx, 1);
  return next;
}

export function applyClearChannelUnread(channels: Channel[], channelId: string): Channel[] {
  const idx = channels.findIndex((c) => c.id === channelId);
  if (idx === -1) return channels;
  const target = channels[idx];
  if (target.unreadCount === 0 && !target.markedUnread) {
    return channels;
  }
  const next = channels.slice();
  next[idx] = { ...target, unreadCount: 0, markedUnread: false };
  return next;
}

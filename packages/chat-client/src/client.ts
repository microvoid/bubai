import type {
  ActivityItem,
  AgentDetail,
  AgentProgressSnapshot,
  AgentProvisionInput,
  AgentProvisionResult,
  AgentRuntimePatch,
  AgentUpdateInput,
  BootstrapPayload,
  BotChannelCanvasResponse,
  BotChannelMessage,
  BotChannelPinsResponse,
  BotChannelSearchResponse,
  BotChannelThreadsResponse,
  BotCreateFollowupTurnInput,
  BotCreateFollowupTurnResponse,
  BotDelegatableAgent,
  BotDelegateCancelPayload,
  BotDelegateCompletePayload,
  BotDelegateProgressPayload,
  BotDelegateRequestEvent,
  BotDelegationCreateInput,
  BotDelegationRecord,
  BotGatewayAgentDescriptor,
  BotGatewayDisconnectInfo,
  BotGatewayHandle,
  BotImChatsResponse,
  BotImSendInput,
  BotImSendResponse,
  BotMessageDetail,
  BotmuxPendingAskQuestion,
  BotRuntimeUpdateEvent,
  BotStaticAbortEvent,
  BotStaticConfigSyncEvent,
  BotStaticRequestEvent,
  BotThreadExportEvent,
  BotTurnCancelEvent,
  BotTurnRequestedEvent,
  Channel,
  ChannelMemberRow,
  ChannelDirectoryEntry,
  ChannelCanvas,
  ChatMessage,
  InstanceInfo,
  MessageAttachment,
  MessageCardStatus,
  MessageMention,
  MessageReminder,
  Participant,
  ProfilePreferences,
  ProfileStatus,
  ServerWsEvent,
  StartupPayload,
  ThreadPayload,
  TurnUsageSnapshot,
  WorkspaceQuotaSnapshot,
  WsConnectionState,
} from './types.js';
import { isDownloadableUploadAttachment } from './attachment-download.js';
import {
  WorkspaceQuotaError,
  parseWorkspaceQuotaErrorPayload,
} from './quota-error.js';

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Server URL is required');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = new URL(withScheme);
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function toWebSocketUrl(baseUrl: string, token?: string): string {
  const normalized = normalizeServerUrl(baseUrl);
  const base = `${normalized.replace(/^http/i, 'ws')}/ws`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

export function toBotGatewayWebSocketUrl(baseUrl: string, token?: string): string {
  const normalized = normalizeServerUrl(baseUrl);
  const base = `${normalized.replace(/^http/i, 'ws')}/ws/bot`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

export interface BubaiClientOptions {
  baseUrl: string;
  token?: string;
  locale?: string | null;
  fetchImpl?: typeof fetch;
}

export interface OutgoingChatMessage {
  messageId: string;
  channelId: string;
  senderId: string;
  content: string;
  threadId?: string;
  replyToId?: string;
  shareToChannel?: boolean;
  attachments?: MessageAttachment[];
  mentions?: MessageMention[];
}

export interface WsHandle {
  sendMessage(payload: OutgoingChatMessage): Promise<void>;
  send(payload: Record<string, unknown>): boolean;
  reconnectNow(): void;
  close(): void;
}

interface WsLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export class MessageDisconnectedError extends Error {}
export class MessageUnconfirmedError extends MessageDisconnectedError {}
export class UploadHttpError extends Error {
  constructor(readonly status: number, message?: string) {
    super(message || `Upload failed (HTTP ${status})`);
  }
}

export interface StaticBundleCreateResult {
  ok: true;
  bundleId: string;
  entryFile: string;
  fileCount: number;
  totalBytes: number;
  openUrl: string;
  attachment: MessageAttachment;
}

function detachAndCloseWs(ws: WsLike): void {
  ws.onopen = null;
  ws.onmessage = null;
  ws.onclose = null;
  ws.onerror = null;
  try {
    ws.close();
  } catch {
    // Reconnect even if the previous socket cannot close cleanly.
  }
}

function extractWsEventDetails(evt: unknown): { code?: number; message?: string } {
  if (!evt || typeof evt !== 'object') return {};
  const rec = evt as {
    code?: unknown;
    reason?: unknown;
    message?: unknown;
    error?: { message?: unknown };
  };
  const code = typeof rec.code === 'number' ? rec.code : undefined;
  const rawMessage =
    (typeof rec.reason === 'string' && rec.reason.trim()) ||
    (typeof rec.message === 'string' && rec.message.trim()) ||
    (typeof rec.error?.message === 'string' && rec.error.message.trim()) ||
    undefined;
  return {
    ...(code !== undefined ? { code } : {}),
    ...(rawMessage ? { message: rawMessage } : {}),
  };
}

export class BubaiClient {
  readonly baseUrl: string;
  private token?: string;
  private locale?: string | null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: BubaiClientOptions) {
    this.baseUrl = normalizeServerUrl(options.baseUrl);
    this.token = options.token;
    this.locale = options.locale?.trim() || null;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  setToken(token?: string): void {
    this.token = token;
  }

  setLocale(locale?: string | null): void {
    this.locale = locale?.trim() || null;
  }

  getLocale(): string | null {
    return this.locale ?? null;
  }

  private localeHeaders(): Record<string, string> {
    if (!this.locale) return {};
    return {
      'Accept-Language': this.locale,
      'X-Bubai-Locale': this.locale,
    };
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...this.localeHeaders(),
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      ...(init.headers as Record<string, string> | undefined),
    };

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      if (res.status === 402) {
        const quotaPayload = parseWorkspaceQuotaErrorPayload(parsed);
        if (quotaPayload) {
          throw new WorkspaceQuotaError(quotaPayload);
        }
      }
      const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
      const msg =
        record && typeof record.message === 'string' && record.message.trim()
          ? record.message.trim()
          : record && 'error' in record
            ? String(record.error)
            : `HTTP ${res.status}`;
      throw Object.assign(new Error(msg), {
        status: res.status,
        ...(record && typeof record.code === 'string' ? { code: record.code } : {}),
        ...(record && record.params && typeof record.params === 'object'
          ? { params: record.params as Record<string, unknown> }
          : {}),
      });
    }
    return parsed as T;
  }

  registerPush(token: string, platform: 'ios' | 'android', locale?: string | null): Promise<{ ok: boolean }> {
    const resolvedLocale = locale !== undefined ? (locale?.trim() || undefined) : (this.locale ?? undefined);
    return this.requestJson('/api/push/register', {
      method: 'POST',
      body: JSON.stringify({
        token,
        platform,
        ...(resolvedLocale ? { locale: resolvedLocale } : {}),
      }),
    });
  }

  registerPushDevice(
    input: { token: string; platform: 'ios' | 'android'; locale?: string | null },
  ): Promise<{ ok: boolean }> {
    return this.registerPush(input.token, input.platform, input.locale);
  }

  unregisterPush(token: string): Promise<{ ok: boolean }> {
    return this.requestJson('/api/push/register', { method: 'DELETE', body: JSON.stringify({ token }) });
  }

  getInstance(): Promise<InstanceInfo> {
    return this.requestJson<InstanceInfo>('/api/instance');
  }

  getWorkspaceQuota(): Promise<WorkspaceQuotaSnapshot> {
    return this.requestJson<WorkspaceQuotaSnapshot>('/api/workspaces/quota');
  }

  getStartup(channelId?: string, userId?: string): Promise<StartupPayload> {
    const params = new URLSearchParams();
    if (channelId) params.set('channelId', channelId);
    if (userId) params.set('userId', userId);
    const qs = params.toString();
    return this.requestJson(`/api/startup${qs ? `?${qs}` : ''}`);
  }

  bootstrap(userId: string): Promise<BootstrapPayload> {
    return this.requestJson<BootstrapPayload>(
      `/api/bootstrap?userId=${encodeURIComponent(userId)}`,
    );
  }

  getChannelMessages(
    channelId: string,
    opts?: { before?: number; beforeId?: string; userId?: string; limit?: number; directoryPreview?: boolean },
  ): Promise<{ messages: ChatMessage[]; hasMore: boolean; nextCursor: number | null; nextCursorId?: string }> {
    const params = new URLSearchParams();
    if (opts?.userId) params.set('userId', opts.userId);
    if (opts?.directoryPreview) params.set('directoryPreview', '1');
    if (opts?.beforeId) params.set('beforeId', opts.beforeId);
    if (opts?.before !== undefined) params.set('before', String(opts.before));
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.requestJson(
      `/api/channels/${encodeURIComponent(channelId)}/messages${qs ? `?${qs}` : ''}`,
    );
  }


  getActivity(userId: string, includeRead = false): Promise<{ items: ActivityItem[]; totalUnread: number }> {
    return this.requestJson(`/api/activity?userId=${encodeURIComponent(userId)}&includeRead=${includeRead}`);
  }

  setActivityRead(item: ActivityItem, unread: boolean): Promise<{ ok: boolean }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(item.channelId)}/activity-read/${encodeURIComponent(item.messageId)}`, {
      method: 'PUT', body: JSON.stringify({ grouped: item.kind === 'thread', activityAt: item.createdAt, unread }),
    });
  }

  listMessageReminders(userId: string): Promise<{ reminders: MessageReminder[] }> {
    return this.requestJson('/api/reminders?userId=' + encodeURIComponent(userId));
  }

  setMessageReminder(channelId: string, messageId: string, dueAt: number, userId: string): Promise<{ ok: boolean }> {
    return this.requestJson('/api/reminders/' + encodeURIComponent(messageId) + '?userId=' + encodeURIComponent(userId), {
      method: 'PUT', body: JSON.stringify({ channelId, dueAt }),
    });
  }

  clearMessageReminder(messageId: string, userId: string): Promise<{ ok: boolean }> {
    return this.requestJson('/api/reminders/' + encodeURIComponent(messageId) + '?userId=' + encodeURIComponent(userId), { method: 'DELETE' });
  }

  updateChannelSettings(channelId: string, input: { userId: string; name?: string; topic?: string; replyMode?: string; maxAgentMentionHops?: number | null }): Promise<{ channel: Channel }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/settings`, {
      method: 'PATCH', body: JSON.stringify(input),
    });
  }

  archiveChannel(channelId: string, input: { userId: string; archived: boolean }): Promise<{ channel: Channel }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/archive`, {
      method: 'PATCH', body: JSON.stringify(input),
    });
  }

  muteChannel(channelId: string, input: { userId: string; muted: boolean }): Promise<{ muted: boolean }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/mute`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  hideChannel(channelId: string, input: { userId: string; hidden: boolean }): Promise<{ hidden: boolean }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/hide`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  placeChannel(channelId: string, input: { userId: string; starred?: boolean; groupId?: string | null }): Promise<{ starred: boolean; groupId: string | null }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/placement`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  markChannelUnread(channelId: string, input: { userId: string }): Promise<{ markedUnread: boolean }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/unread`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  deleteChannel(channelId: string, userId: string): Promise<{ ok: boolean }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}?userId=${encodeURIComponent(userId)}`, { method: 'DELETE' });
  }

  markThreadRead(channelId: string, rootId: string, userId: string): Promise<{ lastReadAt: number }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootId)}/read`, {
      method: 'POST', body: JSON.stringify({ userId }),
    });
  }

  createSidebarGroup(name: string, userId: string): Promise<{ group: { id: string; name: string } }> {
    return this.requestJson('/api/sidebar-groups', { method: 'POST', body: JSON.stringify({ userId, name }) });
  }

  renameSidebarGroup(id: string, name: string, userId: string): Promise<{ group: { id: string; name: string } }> {
    return this.requestJson(`/api/sidebar-groups/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ userId, name }) });
  }

  deleteSidebarGroup(id: string, userId: string): Promise<{ ok: boolean }> {
    return this.requestJson(`/api/sidebar-groups/${encodeURIComponent(id)}?userId=${encodeURIComponent(userId)}`, { method: 'DELETE' });
  }

  createChannel(
    input: {
      name?: string;
      topic?: string;
      userId?: string;
      visibility?: 'public' | 'private';
      ttlSeconds?: number;
    } = {},
  ): Promise<{ channel: Channel }> {
    return this.requestJson('/api/channels', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  getProfileStatus(): Promise<{ status: ProfileStatus | null }> {
    return this.requestJson('/api/profile/status');
  }

  setProfileStatus(status: ProfileStatus | null): Promise<{ status: ProfileStatus | null }> {
    return this.requestJson('/api/profile/status', status
      ? { method: 'PUT', body: JSON.stringify(status) }
      : { method: 'DELETE' });
  }

  getProfilePreferences(): Promise<ProfilePreferences> {
    return this.requestJson('/api/profile/preferences');
  }

  updateProfilePreferences(input: { locale: string | null }): Promise<ProfilePreferences> {
    return this.requestJson('/api/profile/preferences', {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  addDmMembers(channelId: string, participantKeys: string[], history: 'ask' | 'include' | 'start-new' = 'ask') {
    return this.requestJson<{ channel: Channel; historyChoiceRequired?: false } | { historyChoiceRequired: true }>(
      `/api/channels/${encodeURIComponent(channelId)}/dm-members`, {
        method: 'POST', body: JSON.stringify({ participantKeys, history }),
      },
    );
  }

  openDm(input: {
    userId: string;
    targetId: string;
    targetRole: 'human' | 'agent';
    targetName?: string;
  }): Promise<{ channel: Channel }> {
    return this.requestJson('/api/dms', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  getAgentActivity(agentId: string, userId: string, channelId?: string): Promise<{ messages: ChatMessage[] }> {
    const params = new URLSearchParams({ userId });
    if (channelId) params.set('channelId', channelId);
    return this.requestJson(`/api/agents/${encodeURIComponent(agentId)}/activity?${params}`);
  }

  getAgentDetail(agentId: string, userId: string): Promise<{ agent: AgentDetail }> {
    return this.requestJson(
      `/api/agents/${encodeURIComponent(agentId)}?userId=${encodeURIComponent(userId)}`,
    );
  }

  updateAgent(agentId: string, patch: AgentUpdateInput): Promise<{ agent: AgentDetail }> {
    return this.requestJson(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  updateAgentRuntime(
    agentId: string,
    patch: AgentRuntimePatch,
    userId?: string,
  ): Promise<{ agent: AgentDetail }> {
    const qs = userId ? `?userId=${encodeURIComponent(userId)}` : '';
    return this.requestJson(`/api/agents/${encodeURIComponent(agentId)}/runtime${qs}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  answerAsk(input: {
    askId: string;
    larkAppId: string;
    selections: string[][];
    by?: string;
  }): Promise<Record<string, unknown>> {
    return this.requestJson('/api/asks/answer', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  sessionAction(
    sessionId: string,
    op: 'restart' | 'close' | 'resume',
  ): Promise<Record<string, unknown>> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/${op}`,
      { method: 'POST' },
    );
  }

  getTerminalWriteLink(sessionId: string): Promise<{ sessionId: string; url: string | null }> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/write-link`,
    );
  }

  getSessionHistory(sessionId: string): Promise<Record<string, unknown>> {
    return this.requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/history`,
    );
  }

  getThreadPreview(channelId: string, rootId: string, userId?: string): Promise<{ replyCount: number; replyPreviews: ChatMessage[]; unreadReplyCount?: number }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootId)}/preview${userId ? `?userId=${encodeURIComponent(userId)}` : ''}`);
  }

  getThread(channelId: string, rootMessageId: string): Promise<ThreadPayload> {
    return this.requestJson(
      `/api/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootMessageId)}`,
    );
  }

  editMessage(messageId: string, content: string): Promise<{ message: ChatMessage }> {
    return this.requestJson(`/api/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ content }),
    });
  }

  deleteMessage(messageId: string): Promise<{ ok: boolean }> {
    return this.requestJson(`/api/messages/${encodeURIComponent(messageId)}`, {
      method: 'DELETE',
    });
  }

  retryMessage(
    messageId: string,
  ): Promise<{ ok: boolean; message: ChatMessage; error?: string }> {
    return this.requestJson(`/api/messages/${encodeURIComponent(messageId)}/retry`, {
      method: 'POST',
    });
  }

  continueMentionRelay(
    messageId: string,
  ): Promise<{
    ok: boolean;
    alreadyResumed?: boolean;
    message: ChatMessage;
    dispatchedAgentIds: string[];
    failedAgentIds?: string[];
  }> {
    return this.requestJson(`/api/messages/${encodeURIComponent(messageId)}/continue-relay`, {
      method: 'POST',
    });
  }

  cancelMessageTurn(
    messageId: string,
    reason?: string,
  ): Promise<{
    ok: boolean;
    messageId: string;
    agentId: string;
    status: 'cancelling' | 'interrupted';
    delivered: boolean;
  }> {
    return this.requestJson(`/api/messages/${encodeURIComponent(messageId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    });
  }

  toggleReaction(
    messageId: string,
    emoji: string,
    userId: string,
  ): Promise<{ messageId: string; reactions: ChatMessage['reactions'] }> {
    return this.requestJson(`/api/messages/${encodeURIComponent(messageId)}/reactions`, {
      method: 'POST',
      body: JSON.stringify({ emoji, userId }),
    });
  }

  setChannelPin(channelId: string, userId: string, pinned: boolean): Promise<{ pinned: boolean }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/pin`, {
      method: 'PUT', body: JSON.stringify({ userId, pinned }),
    });
  }

  getChannelCanvas(channelId: string, userId: string): Promise<ChannelCanvas> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/canvas?userId=${encodeURIComponent(userId)}`);
  }

  saveChannelCanvas(channelId: string, userId: string, content: string, revision: number): Promise<ChannelCanvas> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/canvas`, {
      method: 'PUT', body: JSON.stringify({ userId, content, revision }),
    });
  }

  getPins(channelId: string): Promise<{ pins: ChatMessage[] }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/pins`);
  }

  pinMessage(channelId: string, messageId: string, userId: string): Promise<{ pins: ChatMessage[] }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/pins`, {
      method: 'POST',
      body: JSON.stringify({ messageId, userId }),
    });
  }

  unpinMessage(channelId: string, messageId: string): Promise<{ pins: ChatMessage[] }> {
    return this.requestJson(
      `/api/channels/${encodeURIComponent(channelId)}/pins/${encodeURIComponent(messageId)}`,
      { method: 'DELETE' },
    );
  }

  markChannelRead(channelId: string, userId: string): Promise<{ ok: boolean }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/read`, {
      method: 'POST',
      body: JSON.stringify({ userId }),
    });
  }

  getChannelMembers(channelId: string): Promise<{ members: ChannelMemberRow[]; ownerId?: string }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/members`);
  }

  upsertChannelMember(
    channelId: string,
    payload: { userId?: string; agentId?: string; autoReply?: boolean },
  ): Promise<{ ok: boolean }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/members`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  removeChannelMember(
    channelId: string,
    payload: { userId?: string; agentId?: string },
  ): Promise<{ ok: boolean }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/members`, {
      method: 'DELETE',
      body: JSON.stringify(payload),
    });
  }

  getChannelDirectory(userId: string): Promise<{ channels: ChannelDirectoryEntry[] }> {
    return this.requestJson('/api/channel-directory?' + new URLSearchParams({ userId }));
  }

  searchMessages(
    query: string,
    userId: string,
  ): Promise<{ results: ChatMessage[]; messages?: ChatMessage[] }> {
    const params = new URLSearchParams({ q: query, userId });
    return this.requestJson(`/api/search?${params.toString()}`);
  }

  async downloadTurnAttachment(turnId: string, sourceId: string, attachment: MessageAttachment, signal: AbortSignal) {
    if (!isDownloadableUploadAttachment(attachment)) {
      throw Object.assign(
        new Error('Attachment is a static preview and cannot be downloaded via /api/uploads/'),
        { status: 400 },
      );
    }
    const stored = attachment.id + '-' + attachment.name.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_').slice(0, 120);
    const relativeUrl = attachment.url?.startsWith('/api/uploads/')
      ? attachment.url
      : '/api/uploads/' + encodeURIComponent(stored);
    const initial = await this.fetchImpl(this.baseUrl + relativeUrl, {
      headers: { 'X-Bubai-Turn': turnId, 'X-Bubai-Source': sourceId,
        ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}) },
      signal, redirect: 'manual',
    });
    let response = initial;
    if (initial.status >= 300 && initial.status < 400) {
      const location = initial.headers.get('location');
      if (!location) {
        throw Object.assign(new Error('Attachment download redirect missing Location'), {
          status: initial.status,
        });
      }
      const target = new URL(location, this.baseUrl);
      if (target.protocol !== 'https:' && target.protocol !== 'http:') {
        throw new Error('Attachment download redirect uses unsupported protocol');
      }
      // Follow signed CDN redirect without leaking BubAI auth or turn headers.
      response = await this.fetchImpl(target.toString(), { signal, redirect: 'error' });
    }
    if (!response.ok || !response.body) {
      throw Object.assign(new Error('Attachment download failed: HTTP ' + response.status), {
        status: response.status,
      });
    }
    return response.body;
  }

  async uploadFile(formData: FormData, options?: { turnId?: string; signal?: AbortSignal }): Promise<MessageAttachment> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...this.localeHeaders(),
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
    const res = await this.fetchImpl(`${this.baseUrl}/api/uploads`, {
      method: 'POST',
      headers: { ...headers, ...(options?.turnId ? { 'X-Bubai-Turn': options.turnId } : {}) },
      body: formData,
      signal: options?.signal,
      redirect: 'error',
    });
    if (!res.ok) {
      if (res.status === 402) {
        const errText = await res.text().catch(() => '');
        const quotaPayload = parseWorkspaceQuotaErrorPayload(errText);
        if (quotaPayload) {
          throw new WorkspaceQuotaError(quotaPayload);
        }
      }
      throw new UploadHttpError(res.status);
    }
    const data = (await res.json()) as { attachment?: MessageAttachment };
    if (!data.attachment) throw new Error('Upload response missing attachment');
    return data.attachment;
  }

  async uploadStaticBundle(
    formData: FormData,
    options?: { turnId?: string; signal?: AbortSignal },
  ): Promise<StaticBundleCreateResult> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...this.localeHeaders(),
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
    const res = await this.fetchImpl(`${this.baseUrl}/api/static/bundles`, {
      method: 'POST',
      headers: { ...headers, ...(options?.turnId ? { 'X-Bubai-Turn': options.turnId } : {}) },
      body: formData,
      signal: options?.signal,
      redirect: 'error',
    });
    if (!res.ok) {
      if (res.status === 402) {
        const errText = await res.text().catch(() => '');
        const quotaPayload = parseWorkspaceQuotaErrorPayload(errText);
        if (quotaPayload) {
          throw new WorkspaceQuotaError(quotaPayload);
        }
      }
      const errText = await res.text().catch(() => '');
      let message = `Static bundle upload failed (HTTP ${res.status})`;
      try {
        const parsed = JSON.parse(errText) as { message?: string | string[]; error?: string };
        if (typeof parsed.message === 'string') message = parsed.message;
        else if (Array.isArray(parsed.message)) message = parsed.message.join(', ');
        else if (typeof parsed.error === 'string') message = parsed.error;
      } catch {
        // Ignore non-JSON error body
      }
      throw new UploadHttpError(res.status, message);
    }
    const data = (await res.json()) as Partial<StaticBundleCreateResult>;
    if (!data.ok || !data.bundleId || !data.attachment) {
      throw new Error('Static bundle upload response missing bundle metadata');
    }
    return data as StaticBundleCreateResult;
  }

  connectWebSocket(params: {
    userId: string;
    onEvent: (event: ServerWsEvent) => void;
    onStateChange?: (state: WsConnectionState) => void;
    heartbeatMs?: number;
    WebSocketImpl?: new (url: string) => WsLike;
  }): WsHandle {
    const WS =
      params.WebSocketImpl ??
      (globalThis.WebSocket as unknown as new (url: string) => WsLike);
    const heartbeatMs = params.heartbeatMs ?? 25_000;

    let closed = false;
    let socket: WsLike | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    const pending = new Map<string, (error?: Error) => void>();
    const cancelPending = () => {
      for (const finish of pending.values()) finish(new MessageUnconfirmedError('连接中断，消息尚未确认'));
    };
    let attempt = 0;
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const clearTimer = () => {
      cancelPending();
      clearInterval(heartbeat);
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = (evt?: unknown) => {
      const code = extractWsEventDetails(evt).code;
      const isServiceRestart = code === 1012;
      attempt = isServiceRestart ? 0 : attempt + 1;
      params.onStateChange?.('reconnecting');
      const delayMs = isServiceRestart
        ? 200 + Math.floor(Math.random() * 300)
        : Math.min(1000 * 2 ** Math.min(attempt - 1, 4), 15_000);
      reconnectTimer = setTimeout(connect, delayMs);
    };

    const connect = () => {
      if (closed) return;
      clearTimer();
      params.onStateChange?.(attempt === 0 ? 'connecting' : 'reconnecting');

      let ws: WsLike;
      try {
        ws = new WS(toWebSocketUrl(this.baseUrl, this.token));
      } catch {
        scheduleReconnect();
        return;
      }
      socket = ws;

      let waitingForPong = false;
      const reconnect = (evt?: unknown) => {
        if (closed || socket !== ws) return;
        clearTimer();
        socket = null;
        detachAndCloseWs(ws);
        scheduleReconnect(evt);
      };

      connectTimer = setTimeout(reconnect, heartbeatMs * 2);

      ws.onopen = () => {
        if (closed || socket !== ws) return;
        if (connectTimer !== null) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        attempt = 0;
        heartbeat = setInterval(() => {
          if (socket !== ws || closed) return;
          if (waitingForPong) return reconnect();
          waitingForPong = true;
          try { ws.send(JSON.stringify({ type: 'ping' })); } catch { reconnect(); }
        }, heartbeatMs);
        params.onStateChange?.('open');
        ws.send(
          JSON.stringify({
            type: 'presence.identify',
            payload: { userId: params.userId },
          }),
        );
      };

      ws.onmessage = (evt) => {
        if (closed || socket !== ws) return;
        try {
          const parsed = JSON.parse(String(evt.data)) as ServerWsEvent;
          if (parsed && typeof parsed.type === 'string') {
            if (parsed.type === 'message.created') pending.get(parsed.payload.id)?.();
            if (parsed.type === 'message.send_failed') pending.get(parsed.payload.messageId)?.(new Error(parsed.payload.message));
            if (parsed.type === 'pong') waitingForPong = false;
            params.onEvent(parsed);
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = reconnect;

      ws.onerror = reconnect;
    };

    connect();

    return {
      sendMessage(payload) {
        return new Promise<void>((resolve, reject) => {
          if (!socket || socket.readyState !== 1) return reject(new MessageDisconnectedError('尚未连接'));
          if (pending.has(payload.messageId)) return reject(new Error('正在等待发送回执'));
          const finish = (error?: Error) => {
            clearTimeout(timer);
            pending.delete(payload.messageId);
            if (error) reject(error);
            else resolve();
          };
          const timer = setTimeout(() => finish(new MessageUnconfirmedError('尚未收到发送回执')), 15_000);
          pending.set(payload.messageId, finish);
          try {
            socket.send(JSON.stringify({ type: 'message.send', payload }));
          } catch (error) {
            finish(new MessageDisconnectedError(error instanceof Error ? error.message : String(error)));
          }
        });
      },
      send(payload) {
        if (!socket || socket.readyState !== 1) return false;
        socket.send(JSON.stringify(payload));
        return true;
      },
      reconnectNow() {
        if (closed) return;
        clearTimer();
        attempt = 0;
        if (socket) {
          const prev = socket;
          socket = null;
          detachAndCloseWs(prev);
        }
        connect();
      },
      close() {
        closed = true;
        clearTimer();
        params.onStateChange?.('closed');
        if (socket) {
          const prev = socket;
          socket = null;
          detachAndCloseWs(prev);
        }
      },
    };
  }

  // ── Unified Agent & Bot Protocol API (shared by CLI, Web, Native, and Bridges) ──

  listAgents(): Promise<{ agents: Participant[] }> {
    return this.requestJson('/api/agents');
  }

  provisionAgent(input: AgentProvisionInput): Promise<AgentProvisionResult> {
    return this.requestJson('/api/agents/provision', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  addChannelMember(
    channelId: string,
    member: { userId?: string; agentId?: string; autoReply?: boolean },
  ): Promise<{ member: ChannelMemberRow }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/members`, {
      method: 'POST',
      body: JSON.stringify(member),
    });
  }

  getAgentReplyPolicies(agentId: string): Promise<Record<string, unknown>> {
    return this.requestJson(`/api/agents/${encodeURIComponent(agentId)}/reply-policies`);
  }

  updateAgentDefaultReplyPolicy(
    agentId: string,
    patch: {
      defaultTriggerMode?: 'mention' | 'always' | 'smart';
      defaultSmartGuide?: string | null;
      defaultAcceptUsers?: {
        mode: 'all' | 'owner_only' | 'allowlist';
        allowedUserIds?: string[];
        blockedUserIds?: string[];
      } | null;
    },
  ): Promise<Record<string, unknown>> {
    return this.requestJson(`/api/agents/${encodeURIComponent(agentId)}/reply-policies`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  updateAgentChannelReplyPolicy(
    agentId: string,
    channelRef: string,
    patch: {
      triggerMode?: 'mention' | 'always' | 'smart' | null;
      smartGuide?: string | null;
      acceptUsers?: {
        mode: 'all' | 'owner_only' | 'allowlist';
        allowedUserIds?: string[];
        blockedUserIds?: string[];
      } | null;
      confirmed?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    return this.requestJson(
      `/api/agents/${encodeURIComponent(agentId)}/channels/${encodeURIComponent(channelRef)}/reply-policy`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  }

  updateBotChannelReplyPolicy(
    agentId: string,
    channelRef: string,
    patch: {
      actingTurnId: string;
      triggerMode?: 'mention' | 'always' | 'smart' | null;
      smartGuide?: string | null;
      acceptUsers?: {
        mode: 'all' | 'owner_only' | 'allowlist';
        allowedUserIds?: string[];
        blockedUserIds?: string[];
      } | null;
      confirmed?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    return this.requestJson(
      `/api/bot/agents/${encodeURIComponent(agentId)}/channels/${encodeURIComponent(channelRef)}/reply-policy`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  }

  registerBotAgents(
    agents: Array<{
      agentId: string;
      adapterType?: 'botmux' | 'gateway' | 'webhook';
      externalId?: string;
      defaultName?: string;
      description?: string;
      cliId?: string;
      workingDir?: string | null;
      capabilities?: string[];
      webhookUrl?: string;
      webhookSecret?: string;
    }>,
  ): Promise<{ ok: boolean; registered: string[] }> {
    return this.requestJson('/api/bot/agents/register', {
      method: 'POST',
      body: JSON.stringify({ agents }),
    });
  }

  sendBotHeartbeat(input: {
    agentId?: string;
    status?: 'online' | 'offline';
    capabilities?: string[];
    ttlMs?: number;
  }): Promise<{ ok: boolean; agentId: string; status: string }> {
    return this.requestJson('/api/bot/heartbeat', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  sendBotMessage(input: {
    standalone?: boolean;
    botId: string;
    channelId?: string;
    channelName?: string;
    content: string;
    threadId?: string | null;
    replyToId?: string | null;
    messageId?: string | null;
    attachments?: MessageAttachment[];
    adapterMeta?: Record<string, unknown>;
  }, signal?: AbortSignal): Promise<{ message: ChatMessage; settledPlaceholder?: boolean }> {
    return this.requestJson('/api/bot/messages', {
      method: 'POST', signal,
      body: JSON.stringify(input),
    });
  }

  createBotSchedule(input: {
    botId: string;
    channelId: string;
    threadId?: string | null;
    title?: string | null;
    prompt: string;
    scheduleKind?: 'interval' | 'cron' | 'once';
    intervalSec?: number;
    cronExpr?: string | null;
    timezone?: string | null;
    runAt?: string | null;
    delaySec?: number;
    expiresAt?: string | null;
    silent?: boolean;
    maxRuns?: number | null;
  }): Promise<{ ok: boolean; schedule: Record<string, unknown> }> {
    return this.requestJson('/api/bot/schedules', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  listChannelSchedules(channelId: string): Promise<{ ok: boolean; schedules: import('./types.js').AgentSchedule[] }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/schedules`);
  }

  listAgentSchedules(agentId: string): Promise<{ ok: boolean; schedules: import('./types.js').AgentSchedule[] }> {
    return this.requestJson(`/api/agents/${encodeURIComponent(agentId)}/schedules`);
  }

  createChannelSchedule(
    channelId: string,
    input: {
      botId: string;
      threadId?: string | null;
      title?: string | null;
      prompt: string;
      scheduleKind?: 'interval' | 'cron' | 'once';
      intervalSec?: number;
      cronExpr?: string | null;
      timezone?: string | null;
      runAt?: string | null;
      expiresAt?: string | null;
      silent?: boolean;
      maxRuns?: number | null;
    },
  ): Promise<{ ok: boolean; schedule: import('./types.js').AgentSchedule }> {
    return this.requestJson(`/api/channels/${encodeURIComponent(channelId)}/schedules`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateSchedule(
    id: string,
    patch: {
      enabled?: boolean;
      title?: string | null;
      prompt?: string;
      scheduleKind?: 'interval' | 'cron' | 'once';
      intervalSec?: number;
      cronExpr?: string | null;
      timezone?: string | null;
      runAt?: string | null;
      expiresAt?: string | null;
      silent?: boolean;
      maxRuns?: number | null;
    },
  ): Promise<{ ok: boolean; schedule: import('./types.js').AgentSchedule }> {
    return this.requestJson(`/api/schedules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  deleteSchedule(id: string): Promise<{ ok: boolean; id: string }> {
    return this.requestJson(`/api/schedules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  runScheduleNow(id: string): Promise<{ ok: boolean; status: string; turnId?: string }> {
    return this.requestJson(`/api/schedules/${encodeURIComponent(id)}/run`, {
      method: 'POST',
    });
  }

  listScheduleRuns(id: string, limit = 20): Promise<{ ok: boolean; runs: import('./types.js').AgentScheduleRun[] }> {
    return this.requestJson(`/api/schedules/${encodeURIComponent(id)}/runs?limit=${limit}`);
  }

  listBotSchedules(channelId: string, botId?: string): Promise<{ ok: boolean; schedules: Array<Record<string, unknown>> }> {
    const params = new URLSearchParams({ channelId });
    if (botId) params.set('botId', botId);
    return this.requestJson(`/api/bot/schedules?${params.toString()}`);
  }

  updateBotSchedule(
    id: string,
    input: {
      channelId: string;
      botId?: string;
      enabled?: boolean;
      title?: string | null;
      prompt?: string;
      scheduleKind?: 'interval' | 'cron' | 'once';
      intervalSec?: number | null;
      cronExpr?: string | null;
      timezone?: string | null;
      runAt?: string | null;
      delaySec?: number | null;
      expiresAt?: string | null;
      silent?: boolean;
      maxRuns?: number | null;
    },
  ): Promise<{ ok: boolean; schedule: Record<string, unknown> }> {
    return this.requestJson(`/api/bot/schedules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  deleteBotSchedule(id: string, channelId: string, botId?: string): Promise<{ ok: boolean; id: string }> {
    const params = new URLSearchParams({ channelId });
    if (botId) params.set('botId', botId);
    return this.requestJson(`/api/bot/schedules/${encodeURIComponent(id)}?${params.toString()}`, {
      method: 'DELETE',
    });
  }

  runBotSchedule(id: string, channelId: string, botId?: string): Promise<{ ok: boolean; status: string; turnId?: string }> {
    return this.requestJson(`/api/bot/schedules/${encodeURIComponent(id)}/run`, {
      method: 'POST',
      body: JSON.stringify({ channelId, ...(botId ? { botId } : {}) }),
    });
  }

  updateBotMessage(
    messageId: string,
    patch: {
      content?: string;
      status?: MessageCardStatus;
      summary?: string;
      progress?: AgentProgressSnapshot;
      adapterMeta?: Record<string, unknown>;
      attachments?: MessageAttachment[];
    },
  ): Promise<{ ok: boolean; message: ChatMessage }> {
    return this.requestJson(`/api/bot/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  completeBotTurn(
    messageId: string,
    input: {
      content: string;
      status: Exclude<MessageCardStatus, 'running' | 'waiting_approval'>;
      attachments?: MessageAttachment[];
      adapterMeta?: Record<string, unknown>;
      usage?: TurnUsageSnapshot;
    },
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true; settled: boolean; messageId?: string; message: ChatMessage | null }> {
    return this.requestJson(`/api/bot/messages/${encodeURIComponent(messageId)}/complete`, {
      method: 'POST',
      body: JSON.stringify(input),
      signal: options?.signal,
    });
  }

  createBotFollowupTurn(
    input: BotCreateFollowupTurnInput,
    options?: { signal?: AbortSignal },
  ): Promise<BotCreateFollowupTurnResponse> {
    return this.requestJson('/api/bot/turns/followup', {
      method: 'POST',
      body: JSON.stringify(input),
      signal: options?.signal,
    });
  }

  patchBotTurnUsage(
    messageId: string,
    usage: TurnUsageSnapshot,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true; updated: boolean; messageId?: string }> {
    return this.requestJson(`/api/bot/messages/${encodeURIComponent(messageId)}/usage`, {
      method: 'PATCH',
      body: JSON.stringify({ usage }),
      signal: options?.signal,
    });
  }

  getBotMessage(
    messageId: string,
    opts?: { botId?: string; signal?: AbortSignal },
  ): Promise<{ ok: boolean; message: BotMessageDetail }> {
    const params = new URLSearchParams();
    if (opts?.botId) params.set('botId', opts.botId);
    const qs = params.toString();
    return this.requestJson(
      `/api/bot/messages/${encodeURIComponent(messageId)}${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        signal: opts?.signal,
      },
    );
  }

  getBotTurnHistory(
    messageId: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; history: BotTurnRequestedEvent['history'] }> {
    return this.requestJson(`/api/bot/messages/${encodeURIComponent(messageId)}/history`, {
      method: 'GET',
      signal,
    });
  }

  sendBotProgress(
    messageId: string,
    progress: AgentProgressSnapshot,
    signal?: AbortSignal,
    options?: { merge?: boolean },
  ): Promise<{ ok: boolean; updated: boolean; message: ChatMessage }> {
    return this.requestJson(`/api/bot/messages/${encodeURIComponent(messageId)}/progress`, {
      method: 'POST', signal,
      body: JSON.stringify(options?.merge ? { progress, merge: true } : { progress }),
    });
  }

  sendBotTurnHeartbeat(
    messageId: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; updated: boolean; heartbeat?: boolean }> {
    return this.requestJson(`/api/bot/messages/${encodeURIComponent(messageId)}/progress`, {
      method: 'POST', signal,
      body: JSON.stringify({ heartbeat: true }),
    });
  }

  createBotAsk(input: {
    askId?: string;
    expiresAt?: number;
    agentId?: string;
    botName?: string;
    sessionId?: string;
    title?: string;
    prompt?: string;
    questions?: BotmuxPendingAskQuestion[];
  }, signal?: AbortSignal): Promise<{ ok: boolean; ask: Record<string, unknown> }> {
    return this.requestJson('/api/bot/asks', {
      method: 'POST', signal,
      body: JSON.stringify(input),
    });
  }

  createToolPermissionAsk(
    messageId: string,
    input: { askId: string; expiresAt: number; question: string },
    signal?: AbortSignal,
  ): Promise<{ ask: { askId: string; permissionOwnerId: string } }> {
    return this.requestJson(`/api/bot/messages/${encodeURIComponent(messageId)}/permission-asks`, {
      method: 'POST', signal, body: JSON.stringify(input),
    });
  }

  getBotChannelMessages(
    channelId: string,
    opts?: {
      botId?: string;
      threadId?: string;
      scope?: 'current' | 'ambient' | 'channel';
      before?: string;
      limit?: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    channelId: string;
    threadId: string | null;
    scope?: 'current' | 'ambient' | 'channel';
    messages: BotChannelMessage[];
  }> {
    const params = new URLSearchParams();
    if (opts?.botId) params.set('botId', opts.botId);
    if (opts?.threadId) params.set('threadId', opts.threadId);
    if (opts?.scope) params.set('scope', opts.scope);
    if (opts?.before) params.set('before', opts.before);
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.requestJson(
      `/api/bot/channels/${encodeURIComponent(channelId)}/messages${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        signal: opts?.signal,
      },
    );
  }

  searchBotChannelMessages(
    channelId: string,
    opts: {
      q?: string;
      botId?: string;
      threadId?: string;
      sender?: string;
      hasAttachments?: boolean;
      limit?: number;
      signal?: AbortSignal;
    },
  ): Promise<BotChannelSearchResponse> {
    const params = new URLSearchParams();
    if (opts.q) params.set('q', opts.q);
    if (opts.botId) params.set('botId', opts.botId);
    if (opts.threadId) params.set('threadId', opts.threadId);
    if (opts.sender) params.set('sender', opts.sender);
    if (opts.hasAttachments) params.set('hasAttachments', '1');
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.requestJson(
      `/api/bot/channels/${encodeURIComponent(channelId)}/search${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        signal: opts.signal,
      },
    );
  }

  listBotChannelThreads(
    channelId: string,
    opts?: {
      botId?: string;
      limit?: number;
      signal?: AbortSignal;
    },
  ): Promise<BotChannelThreadsResponse> {
    const params = new URLSearchParams();
    if (opts?.botId) params.set('botId', opts.botId);
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.requestJson(
      `/api/bot/channels/${encodeURIComponent(channelId)}/threads${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        signal: opts?.signal,
      },
    );
  }

  getBotChannelPins(
    channelId: string,
    opts?: {
      botId?: string;
      limit?: number;
      signal?: AbortSignal;
    },
  ): Promise<BotChannelPinsResponse> {
    const params = new URLSearchParams();
    if (opts?.botId) params.set('botId', opts.botId);
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.requestJson(
      `/api/bot/channels/${encodeURIComponent(channelId)}/pins${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        signal: opts?.signal,
      },
    );
  }

  getBotChannelCanvas(
    channelId: string,
    opts?: {
      botId?: string;
      signal?: AbortSignal;
    },
  ): Promise<BotChannelCanvasResponse> {
    const params = new URLSearchParams();
    if (opts?.botId) params.set('botId', opts.botId);
    const qs = params.toString();
    return this.requestJson(
      `/api/bot/channels/${encodeURIComponent(channelId)}/canvas${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        signal: opts?.signal,
      },
    );
  }

  listBotImChats(
    opts?: {
      botId?: string;
      platform?: string;
      installationId?: string;
      signal?: AbortSignal;
    },
  ): Promise<BotImChatsResponse> {
    const params = new URLSearchParams();
    if (opts?.botId) params.set('botId', opts.botId);
    if (opts?.platform) params.set('platform', opts.platform);
    if (opts?.installationId) params.set('installationId', opts.installationId);
    const qs = params.toString();
    return this.requestJson(`/api/bot/im/chats${qs ? `?${qs}` : ''}`, {
      method: 'GET',
      signal: opts?.signal,
    });
  }

  sendBotImMessage(
    input: BotImSendInput,
    options?: { signal?: AbortSignal },
  ): Promise<BotImSendResponse> {
    return this.requestJson('/api/bot/im/send', {
      method: 'POST',
      body: JSON.stringify(input),
      signal: options?.signal,
    });
  }

  listDelegateAgents(
    params?: { botId?: string; channelId?: string },
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean; agents: BotDelegatableAgent[] }> {
    const qs = new URLSearchParams();
    if (params?.botId) qs.set('botId', params.botId);
    if (params?.channelId) qs.set('channelId', params.channelId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.requestJson(`/api/bot/agents${suffix}`, {
      signal: options?.signal,
    });
  }

  createDelegation(
    input: BotDelegationCreateInput,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean; delegation: BotDelegationRecord }> {
    return this.requestJson('/api/bot/delegations', {
      method: 'POST',
      body: JSON.stringify(input),
      signal: options?.signal,
    });
  }

  getDelegation(
    delegationId: string,
    params?: { botId?: string },
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean; delegation: BotDelegationRecord }> {
    const qs = params?.botId ? `?botId=${encodeURIComponent(params.botId)}` : '';
    return this.requestJson(`/api/bot/delegations/${encodeURIComponent(delegationId)}${qs}`, {
      signal: options?.signal,
    });
  }

  cancelDelegation(
    delegationId: string,
    params?: { botId?: string; reason?: string },
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean; delegationId: string; status: string }> {
    return this.requestJson(`/api/bot/delegations/${encodeURIComponent(delegationId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify(params ?? {}),
      signal: options?.signal,
    });
  }

  async uploadDelegationArtifact(
    delegationId: string,
    formData: FormData,
    options?: { botId?: string; signal?: AbortSignal },
  ): Promise<MessageAttachment> {
    const qs = options?.botId ? `?botId=${encodeURIComponent(options.botId)}` : '';
    const headers: Record<string, string> = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/bot/delegations/${encodeURIComponent(delegationId)}/artifacts${qs}`,
      {
        method: 'POST',
        headers,
        body: formData,
        signal: options?.signal,
      },
    );
    const data = (await res.json().catch(() => ({}))) as MessageAttachment & {
      error?: string;
      message?: string;
    };
    if (!res.ok) {
      throw new Error(data.error || data.message || `Delegation artifact upload failed (${res.status})`);
    }
    return data;
  }

  async downloadDelegationArtifact(
    delegationId: string,
    attachmentId: string,
    options?: { botId?: string; signal?: AbortSignal },
  ): Promise<ArrayBuffer> {
    const qs = options?.botId ? `?botId=${encodeURIComponent(options.botId)}` : '';
    const headers: Record<string, string> = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/bot/delegations/${encodeURIComponent(delegationId)}/artifacts/${encodeURIComponent(attachmentId)}${qs}`,
      {
        method: 'GET',
        headers,
        signal: options?.signal,
      },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      throw new Error(data.error || data.message || `Delegation artifact download failed (${res.status})`);
    }
    return await res.arrayBuffer();
  }

  connectBotGateway(params: {
    agents: BotGatewayAgentDescriptor[];
    onWelcome?: (payload: {
      connectionId: string;
      agentIds: string[];
      staticConfigs?: Array<Omit<BotStaticConfigSyncEvent, 'type'>>;
    }) => void;
    onTurnRequested?: (event: BotTurnRequestedEvent) => void;
    onTurnCancel?: (event: BotTurnCancelEvent) => void;
    onAskAnswered?: (payload: {
      askId: string;
      permissionOwnerId?: string;
      larkAppId: string;
      selections: string[][];
      by?: string;
    }) => void;
    onRuntimeUpdate?: (event: BotRuntimeUpdateEvent) => void;
    onThreadExport?: (event: BotThreadExportEvent) => void;
    onStaticConfigSync?: (event: BotStaticConfigSyncEvent) => void;
    onStaticRequest?: (event: BotStaticRequestEvent) => void;
    onStaticAbort?: (event: BotStaticAbortEvent) => void;
    onDelegateRequest?: (event: BotDelegateRequestEvent) => void;
    onDelegateProgress?: (event: BotDelegateProgressPayload) => void;
    onDelegateComplete?: (event: BotDelegateCompletePayload) => void;
    onDelegateCancel?: (event: BotDelegateCancelPayload) => void;
    onStateChange?: (state: WsConnectionState) => void;
    onDisconnect?: (info: BotGatewayDisconnectInfo) => void;
    getActiveTurnIds?: () => readonly string[];
    heartbeatMs?: number;
    WebSocketImpl?: new (url: string) => WsLike;
  }): BotGatewayHandle {
    const WS =
      params.WebSocketImpl ??
      (globalThis.WebSocket as unknown as new (url: string) => WsLike);
    const heartbeatMs = params.heartbeatMs ?? 15_000;
    const responseTimeoutMs = Math.min(10_000, heartbeatMs * 2);

    let closed = false;
    let socket: WsLike | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let healthTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const clearHealthTimer = () => {
      if (healthTimer !== null) {
        clearTimeout(healthTimer);
        healthTimer = null;
      }
    };

    const clearTimers = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      clearHealthTimer();
    };

    const sendRaw = (payload: Record<string, unknown>): boolean => {
      if (!socket || socket.readyState !== 1) return false;
      socket.send(JSON.stringify(payload));
      return true;
    };

    const scheduleReconnect = (
      reason: BotGatewayDisconnectInfo['reason'],
      opened: boolean,
      evt?: unknown,
    ) => {
      const details = extractWsEventDetails(evt);
      const isServiceRestart = reason === 'close' && details.code === 1012;
      attempt = isServiceRestart ? 0 : attempt + 1;
      const isUnexpectedDropOfLiveSocket =
        opened && attempt === 1 && (reason === 'close' || reason === 'error');
      const delayMs = isServiceRestart
        ? 200 + Math.floor(Math.random() * 300)
        : isUnexpectedDropOfLiveSocket
          ? 250 + Math.floor(Math.random() * 250)
          : Math.min(1000 * 2 ** Math.min(attempt - 1, 4), 15_000);
      reconnectTimer = setTimeout(connect, delayMs);
      params.onDisconnect?.({
        reason,
        attempt: isServiceRestart ? 1 : attempt,
        opened,
        ...details,
      });
      params.onStateChange?.('reconnecting');
    };

    const connect = () => {
      if (closed) return;
      clearTimers();
      params.onStateChange?.(attempt === 0 ? 'connecting' : 'reconnecting');

      let ws: WsLike;
      try {
        ws = new WS(toBotGatewayWebSocketUrl(this.baseUrl, this.token));
      } catch (err) {
        scheduleReconnect('error', false, err);
        return;
      }
      socket = ws;
      let opened = false;
      let waitingForPong = false;

      const reconnect = (reason: BotGatewayDisconnectInfo['reason'] = 'close', evt?: unknown) => {
        if (closed || socket !== ws) return;
        socket = null;
        clearTimers();
        detachAndCloseWs(ws);
        scheduleReconnect(reason, opened, evt);
      };

      const readActiveTurnIds = (): string[] | undefined => {
        if (!params.getActiveTurnIds) return undefined;
        try {
          const raw = params.getActiveTurnIds();
          const seen = new Set<string>();
          for (const id of raw) {
            if (typeof id !== 'string') continue;
            const trimmed = id.trim();
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            if (seen.size >= 128) break;
          }
          return [...seen];
        } catch {
          return undefined;
        }
      };

      const scheduleHeartbeat = () => {
        clearHealthTimer();
        waitingForPong = false;
        healthTimer = setTimeout(() => {
          waitingForPong = true;
          healthTimer = setTimeout(() => reconnect('timeout'), responseTimeoutMs);
          try {
            const activeTurnIds = readActiveTurnIds();
            ws.send(
              JSON.stringify(
                activeTurnIds !== undefined
                  ? { type: 'bot.ping', payload: { activeTurnIds } }
                  : { type: 'bot.ping' },
              ),
            );
          } catch (err) {
            reconnect('error', err);
          }
        }, heartbeatMs);
      };

      // The transport can open without the gateway completing registration.
      healthTimer = setTimeout(() => reconnect('timeout'), responseTimeoutMs);

      ws.onopen = () => {
        if (closed || socket !== ws) return;
        opened = true;
        params.onStateChange?.('open');
        if (closed || socket !== ws) return;

        try {
          const activeTurnIds = readActiveTurnIds();
          ws.send(
            JSON.stringify({
              type: 'bot.hello',
              payload: {
                adapterType: 'gateway',
                protocolFeatures: ['turn_ack'],
                agents: params.agents,
                ...(activeTurnIds !== undefined ? { activeTurnIds } : {}),
              },
            }),
          );
        } catch (err) {
          reconnect('error', err);
        }
      };

      ws.onmessage = (evt) => {
        if (closed || socket !== ws) return;
        try {
          const parsed = JSON.parse(String(evt.data)) as { type?: string; payload?: unknown };
          if (parsed.type === 'bot.welcome' && parsed.payload) {
            attempt = 0;
            scheduleHeartbeat();
            const welcomePayload = parsed.payload as {
              connectionId: string;
              agentIds: string[];
              staticConfigs?: Array<Omit<BotStaticConfigSyncEvent, 'type'>>;
            };
            params.onWelcome?.(welcomePayload);
            if (Array.isArray(welcomePayload.staticConfigs) && params.onStaticConfigSync) {
              for (const syncItem of welcomePayload.staticConfigs) {
                if (syncItem && typeof syncItem === 'object') {
                  params.onStaticConfigSync({
                    type: 'bot.static.config.sync',
                    ...syncItem,
                  });
                }
              }
            }
          } else if (parsed.type === 'bot.pong' && waitingForPong) {
            scheduleHeartbeat();
          } else if (parsed.type === 'turn.requested') {
            const turnEvent = parsed as unknown as BotTurnRequestedEvent;
            try {
              if (ws.readyState === 1) {
                ws.send(
                  JSON.stringify({
                    type: 'bot.turn.ack',
                    payload: {
                      eventId: turnEvent.eventId,
                      turnId: turnEvent.turnId,
                      botId: turnEvent.botId,
                    },
                  }),
                );
              }
            } catch {
              // Best-effort ACK; reconnect will re-deliver if the socket died concurrently.
            }
            params.onTurnRequested?.(turnEvent);
          } else if (parsed.type === 'bot.turn.cancel' && parsed.payload) {
            const payload = parsed.payload as Omit<BotTurnCancelEvent, 'type'>;
            params.onTurnCancel?.({
              type: 'bot.turn.cancel',
              ...payload,
            });
          } else if (parsed.type === 'ask.answered' && parsed.payload) {
            params.onAskAnswered?.(
              parsed.payload as {
                askId: string;
                larkAppId: string;
                selections: string[][];
                by?: string;
              },
            );
          } else if (parsed.type === 'bot.runtime.update' && parsed.payload) {
            const payload = parsed.payload as Omit<BotRuntimeUpdateEvent, 'type'>;
            params.onRuntimeUpdate?.({
              type: 'bot.runtime.update',
              ...payload,
            });
          } else if (parsed.type === 'bot.thread.export' && parsed.payload) {
            const payload = parsed.payload as Omit<BotThreadExportEvent, 'type'>;
            params.onThreadExport?.({
              type: 'bot.thread.export',
              ...payload,
            });
          } else if (parsed.type === 'bot.static.config.sync' && parsed.payload) {
            const payload = parsed.payload as Omit<BotStaticConfigSyncEvent, 'type'>;
            params.onStaticConfigSync?.({
              type: 'bot.static.config.sync',
              ...payload,
            });
          } else if (parsed.type === 'bot.static.request' && parsed.payload) {
            const payload = parsed.payload as Omit<BotStaticRequestEvent, 'type'>;
            params.onStaticRequest?.({
              type: 'bot.static.request',
              ...payload,
            });
          } else if (parsed.type === 'bot.static.abort' && parsed.payload) {
            const payload = parsed.payload as Omit<BotStaticAbortEvent, 'type'>;
            params.onStaticAbort?.({
              type: 'bot.static.abort',
              ...payload,
            });
          } else if (parsed.type === 'bot.delegate.request' && parsed.payload) {
            const payload = parsed.payload as Omit<BotDelegateRequestEvent, 'type'>;
            params.onDelegateRequest?.({
              type: 'bot.delegate.request',
              ...payload,
            });
          } else if (parsed.type === 'bot.delegate.progress' && parsed.payload) {
            params.onDelegateProgress?.(parsed.payload as BotDelegateProgressPayload);
          } else if (parsed.type === 'bot.delegate.complete' && parsed.payload) {
            params.onDelegateComplete?.(parsed.payload as BotDelegateCompletePayload);
          } else if (parsed.type === 'bot.delegate.cancel' && parsed.payload) {
            params.onDelegateCancel?.(parsed.payload as BotDelegateCancelPayload);
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = (evt) => reconnect('close', evt);

      ws.onerror = (evt) => reconnect('error', evt);
    };

    connect();

    return {
      send: sendRaw,
      sendPresence(agentId, status, capabilities) {
        return sendRaw({
          type: 'bot.presence',
          payload: { agentId, status, ...(capabilities ? { capabilities } : {}) },
        });
      },
      sendTurnProgress(messageId, progress) {
        return sendRaw({
          type: 'bot.turn.progress',
          payload: { messageId, progress },
        });
      },
      sendTurnComplete(payload) {
        return sendRaw({
          type: 'bot.turn.complete',
          payload,
        });
      },
      createAsk(payload) {
        return sendRaw({
          type: 'bot.ask.create',
          payload,
        });
      },
      sendRuntimeUpdateAck(payload) {
        return sendRaw({
          type: 'bot.runtime.ack',
          payload,
        });
      },
      sendThreadExportChunk(payload) {
        return sendRaw({
          type: 'bot.thread.export.chunk',
          payload,
        });
      },
      sendThreadExportAck(payload) {
        return sendRaw({
          type: 'bot.thread.export.ack',
          payload,
        });
      },
      sendStaticConfigAck(payload) {
        return sendRaw({
          type: 'bot.static.config.ack',
          payload,
        });
      },
      sendStaticHead(payload) {
        return sendRaw({
          type: 'bot.static.head',
          payload,
        });
      },
      sendStaticChunk(payload) {
        return sendRaw({
          type: 'bot.static.chunk',
          payload,
        });
      },
      sendStaticEnd(payload) {
        return sendRaw({
          type: 'bot.static.end',
          payload,
        });
      },
      sendDelegateProgress(payload) {
        return sendRaw({
          type: 'bot.delegate.progress',
          payload,
        });
      },
      sendDelegateComplete(payload) {
        return sendRaw({
          type: 'bot.delegate.complete',
          payload,
        });
      },
      sendDelegateCancel(payload) {
        return sendRaw({
          type: 'bot.delegate.cancel',
          payload,
        });
      },
      reconnectNow() {
        if (closed) return;
        clearTimers();
        attempt = 0;
        if (socket) {
          const prev = socket;
          socket = null;
          detachAndCloseWs(prev);
        }
        connect();
      },
      close() {
        closed = true;
        clearTimers();
        params.onStateChange?.('closed');
        if (socket) {
          const prev = socket;
          socket = null;
          detachAndCloseWs(prev);
        }
      },
    };
  }
}
